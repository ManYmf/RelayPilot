use super::client;
use anyhow::{Context as _, Result, bail, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use sha2::{Digest as _, Sha256};
use std::{net::Ipv4Addr, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncReadExt as _, AsyncWrite, AsyncWriteExt as _},
    net::{TcpListener, TcpSocket, TcpStream},
    time::{sleep, timeout},
};

pub(super) fn valid_account(user: &str) -> bool {
    user.len() <= 20 && client::valid_username(user) && !user.bytes().any(|b| b.is_ascii_uppercase())
}

pub(super) fn valid_key(key: &str) -> bool {
    key.strip_prefix("ssh-ed25519 ")
        .filter(|s| s.len() == 68)
        .and_then(|s| STANDARD.decode(s).ok())
        .is_some_and(|blob| blob.len() == 51 && blob.starts_with(b"\0\0\0\x0bssh-ed25519\0\0\0\x20"))
}

pub(super) fn nonce() -> Result<String> {
    let mut random = [0; 16];
    getrandom::fill(&mut random).map_err(|_| anyhow::anyhow!("无法生成配对随机数。"))?;
    Ok(random.iter().map(|v| format!("{v:02x}")).collect())
}

pub(super) fn valid_nonce(s: &str) -> bool {
    s.len() == 32 && s.bytes().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

pub(super) async fn write_frame<S: AsyncWrite + Unpin + Send, T: Serialize + Sync>(s: &mut S, value: &T) -> Result<()> {
    let bytes = serde_json::to_vec(value)?;
    ensure!(bytes.len() <= 4096, "配对数据超出限制。");
    s.write_u32(bytes.len() as u32).await?;
    s.write_all(&bytes).await?;
    s.flush().await?;
    Ok(())
}

pub(super) async fn read_frame<S: AsyncRead + Unpin, T: DeserializeOwned>(s: &mut S) -> Result<T> {
    let n = s.read_u32().await?;
    ensure!(
        (1..=4096).contains(&n),
        "收到无效配对消息，请确认对端使用同一版 RelayPilot，且没有其他服务占用端口 22。"
    );
    let mut buf = vec![0; n as usize];
    s.read_exact(&mut buf).await?;
    Ok(serde_json::from_slice(&buf)?)
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Endpoint {
    pub local_id: String,
    pub local_ip: Ipv4Addr,
    pub peer_id: String,
    pub peer_ip: Ipv4Addr,
    pub user: String,
}

impl Endpoint {
    pub fn listener(&self) -> bool {
        self.local_ip < self.peer_ip
    }

    pub fn validate(&self) -> Result<()> {
        ensure!(
            self.local_id != self.peer_id && self.local_ip != self.peer_ip,
            "两端身份重复。"
        );
        for s in [&self.local_id, &self.peer_id] {
            ensure!(
                !s.is_empty()
                    && s.len() <= 128
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.')),
                "设备标识无效。"
            );
        }
        for ip in [self.local_ip, self.peer_ip] {
            ensure!(
                client::mesh_ip(&ip.to_string()).is_some(),
                "需要有效的 Tailscale IPv4 地址。"
            );
        }
        ensure!(valid_account(&self.user), "需要有效的小写 Windows 本地账户名。");
        Ok(())
    }

    pub async fn connect(&self) -> Result<TcpStream> {
        self.validate()?;
        timeout(Duration::from_secs(180), async {
            if self.listener() {
                let listener = TcpListener::bind((self.local_ip, 22))
                    .await
                    .context("无法在本机虚拟地址启动配对，请检查 TCP 22 是否被占用。")?;
                loop {
                    let (stream, source) = listener.accept().await?;
                    if source.ip() == self.peer_ip {
                        return Ok(stream);
                    }
                }
            }
            loop {
                let socket = TcpSocket::new_v4()?;
                socket.bind((self.local_ip, 0).into())?;
                if let Ok(Ok(stream)) = timeout(Duration::from_secs(4), socket.connect((self.peer_ip, 22).into())).await
                {
                    return Ok(stream);
                }
                sleep(Duration::from_secs(1)).await;
            }
        })
        .await
        .context("未等到对端。请在两台电脑上选择对方并开始配对，确认虚拟网络允许这两台设备互访 TCP 22。")?
    }
}

// The Tailscale tunnel already authenticates the endpoints. Commit to both identities,
// accounts and public keys before revealing random nonces for a fresh comparison code.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Offer {
    pub node: Endpoint,
    pub nonce: String,
    pub key: String,
    pub host: String,
}

impl Offer {
    fn validate(&self) -> Result<()> {
        self.node.validate()?;
        ensure!(
            valid_nonce(&self.nonce) && valid_key(&self.key) && valid_key(&self.host) && self.key != self.host,
            "配对公钥或会话标识无效。"
        );
        Ok(())
    }
    fn commitment(&self) -> Result<[u8; 32]> {
        let mut digest = Sha256::new();
        digest.update(b"RelayPilot-SSH-pair-v1\0");
        digest.update(serde_json::to_vec(self)?);
        Ok(digest.finalize().into())
    }
}

pub(super) async fn exchange<S: AsyncRead + AsyncWrite + Unpin + Send>(
    s: &mut S,
    own: &Offer,
) -> Result<(Offer, String)> {
    own.validate()?;
    let first = own.commitment()?;
    write_frame(s, &first).await?;
    let second: [u8; 32] = read_frame(s).await?;
    ensure!(first != second, "收到重复配对请求。");
    write_frame(s, own).await?;
    let remote: Offer = read_frame(s).await?;
    remote.validate()?;
    ensure!(remote.commitment()? == second, "配对过程中的公钥发生变化。");
    let (a, b) = (&own.node, &remote.node);
    ensure!(
        a.local_id == b.peer_id && a.peer_id == b.local_id && a.local_ip == b.peer_ip && a.peer_ip == b.local_ip,
        "对端选择的设备与本机不符。"
    );
    if own.nonce == remote.nonce
        || [&own.key, &own.host]
            .iter()
            .any(|k| **k == remote.key || **k == remote.host)
    {
        bail!("两台设备不能共用密钥或会话。");
    }
    let mut hash = Sha256::new();
    hash.update(b"RelayPilot-SSH-code-v1\0");
    for part in if a.listener() { [first, second] } else { [second, first] } {
        hash.update(part);
    }
    let mut short = [0; 8];
    short.copy_from_slice(&hash.finalize()[..8]);
    Ok((remote, format!("{:08}", u64::from_be_bytes(short) % 100_000_000)))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn offer(a: u8, b: u8) -> Offer {
        let key = |v| {
            format!(
                "ssh-ed25519 {}",
                STANDARD.encode([b"\0\0\0\x0bssh-ed25519\0\0\0\x20".as_slice(), &[v; 32]].concat())
            )
        };
        Offer {
            node: Endpoint {
                local_id: format!("n{a}"),
                local_ip: Ipv4Addr::new(100, 80, 1, a),
                peer_id: format!("n{b}"),
                peer_ip: Ipv4Addr::new(100, 80, 1, b),
                user: format!("user{a}"),
            },
            key: key(a),
            host: key(a + 10),
            nonce: format!("{a:032x}"),
        }
    }
    #[tokio::test]
    async fn two_sides_get_same_fresh_code() -> Result<()> {
        let (mut a, mut b) = tokio::io::duplex(4096);
        let (x, mut y) = (offer(1, 2), offer(2, 1));
        let (left, right) = tokio::join!(exchange(&mut a, &x), exchange(&mut b, &y));
        let (remote, code) = left?;
        assert_eq!(remote.key, y.key);
        assert_eq!(code, right?.1);
        assert_eq!(code.len(), 8);
        y.nonce = nonce()?;
        let (left, right) = tokio::join!(exchange(&mut a, &x), exchange(&mut b, &y));
        assert_ne!(code, left?.1);
        assert_ne!(code, right?.1);
        Ok(())
    }
    #[tokio::test]
    async fn wrong_target_and_reflection_rejected() {
        for y in [offer(2, 3), offer(1, 2)] {
            let (mut a, mut b) = tokio::io::duplex(4096);
            let x = offer(1, 2);
            let (left, right) = tokio::join!(exchange(&mut a, &x), exchange(&mut b, &y));
            assert!(left.is_err() && right.is_err());
        }
    }
    #[tokio::test]
    async fn rejects_substitution_and_oversized_frames() -> Result<()> {
        let (mut a, mut b) = tokio::io::duplex(4096);
        let mut y = offer(2, 1);
        write_frame(&mut b, &y.commitment()?).await?;
        y.node.user = "mallory".into();
        write_frame(&mut b, &y).await?;
        assert!(exchange(&mut a, &offer(1, 2)).await.is_err());
        b.write_u32(u32::MAX).await?;
        assert!(read_frame::<_, Offer>(&mut a).await.is_err());
        Ok(())
    }
    #[test]
    fn only_two_mesh_ipv4_addresses_and_public_data() {
        let mut x = offer(1, 2);
        assert!(x.validate().is_ok());
        for s in ["", "root@host", "a\n", "ALICE", "a/../id", "a b", "-a"] {
            assert!(!valid_account(s));
        }
        assert!(!valid_key(&(x.host.clone() + "\ncommand=bad")));
        x.node.peer_ip = Ipv4Addr::LOCALHOST;
        assert!(x.validate().is_err());
    }
}
