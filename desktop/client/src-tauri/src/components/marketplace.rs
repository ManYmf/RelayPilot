use super::updates;
use reqwest::{Client, StatusCode, header::ACCEPT, redirect};
use serde_json::{Value, json};
use std::time::Duration;

const GALLERY: &str = "https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery";
const EXTENSION: &str = "ms-vscode-remote.remote-ssh";
const ENGINE: &str = "Microsoft.VisualStudio.Code.Engine";
const PREVIEW: &str = "Microsoft.VisualStudio.Code.PreRelease";

// IncludeVersions | IncludeVersionProperties | ExcludeNonValidated |
// IncludeLatestPrereleaseAndStableVersionOnly. LatestVersionOnly may return just a preview.
const FLAGS: u32 = 1 | 16 | 32 | 65536;

pub(super) fn version(value: &str) -> Option<[u32; 3]> {
    let mut parts = value.split('.');
    let mut result = [0; 3];
    for field in &mut result {
        let part = parts.next()?;
        if part.len() > 9 || !part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        *field = part.parse().ok()?;
    }
    parts.next().is_none().then_some(result)
}

fn compatible(release: &Value, code: Option<&str>) -> Option<[u32; 3]> {
    let platform = &release["targetPlatform"];
    if !platform.is_null() && platform != "universal" && platform != "win32-x64" {
        return None;
    }
    if release["flags"] != "validated" {
        return None;
    }
    let properties = release["properties"].as_array()?;
    if properties.iter().any(|p| p["key"] == PREVIEW && p["value"] != "false") {
        return None;
    }
    // Remote - SSH declares a caret range. Reject unfamiliar ranges rather than
    // offering an extension the installed stable editor cannot load.
    if let Some(editor) = code {
        let engine = properties.iter().find(|p| p["key"] == ENGINE)?["value"].as_str()?;
        let minimum = version(engine.strip_prefix('^')?)?;
        let installed = version(editor)?;
        if minimum[0] == 0 || installed[0] != minimum[0] || installed < minimum {
            return None;
        }
    }
    version(release["version"].as_str()?)
}

fn select(data: &Value, code: Option<&str>) -> Option<String> {
    let extension = data.pointer("/results/0/extensions/0")?;
    let publisher = &extension["publisher"];
    if publisher["publisherName"] != "ms-vscode-remote"
        || publisher["publisherId"] != "ac9410a2-0d75-40ec-90de-b59bb705801d"
        || extension["extensionName"] != "remote-ssh"
        || extension["extensionId"] != "607fd052-be03-4363-b657-2bd62b83d28a"
    {
        return None;
    }
    let [major, minor, patch] = extension["versions"]
        .as_array()?
        .iter()
        .filter_map(|r| compatible(r, code))
        .max()?;
    Some(format!("{major}.{minor}.{patch}"))
}

pub(super) async fn latest(code: Option<&str>) -> Option<String> {
    let client = Client::builder()
        .https_only(true)
        .redirect(redirect::Policy::none())
        .timeout(Duration::from_secs(8))
        .build()
        .ok()?;
    let response = client
        .post(GALLERY)
        .header(ACCEPT, "application/json;api-version=7.2-preview.1")
        .json(&json!({
            "filters": [{"criteria": [
                {"filterType": 7, "value": EXTENSION},
                {"filterType": 8, "value": "Microsoft.VisualStudio.Code"}
            ], "pageNumber": 1, "pageSize": 1}],
            "assetTypes": [],
            "flags": FLAGS
        }))
        .send()
        .await
        .ok()?;
    if response.status() != StatusCode::OK {
        return None;
    }
    select(&updates::read_json(response).await?, code)
}

#[cfg(test)]
mod tests {
    use super::select;
    use serde_json::{Value, json};

    fn release(version: &str, flags: &str, properties: Value) -> Value {
        json!({"version": version, "targetPlatform": "win32-x64", "flags": flags, "properties": properties})
    }

    fn validated(version: &str) -> Value {
        release(
            version,
            "validated",
            json!([{"key": "Microsoft.VisualStudio.Code.Engine", "value": "^1.80.0"}]),
        )
    }

    fn sample(versions: Vec<Value>) -> Value {
        json!({"results": [{"extensions": [{
            "publisher": {"publisherName": "ms-vscode-remote", "publisherId": "ac9410a2-0d75-40ec-90de-b59bb705801d"},
            "extensionName": "remote-ssh", "extensionId": "607fd052-be03-4363-b657-2bd62b83d28a",
            "versions": versions
        }]}]})
    }

    #[test]
    fn stable_wins_over_preceding_preview() {
        let preview = release(
            "1.0.300",
            "validated",
            json!([{"key": "Microsoft.VisualStudio.Code.PreRelease", "value": "true"}]),
        );
        let data = sample(vec![preview, validated("1.0.200"), validated("1.0.100")]);
        assert_eq!(select(&data, None).as_deref(), Some("1.0.200"));
    }

    #[test]
    fn rejects_flagged_and_property_previews() {
        let flagged = release("1.0.300", "validated, prerelease", json!([]));
        let marked = release(
            "1.0.200",
            "validated",
            json!([{"key": "Microsoft.VisualStudio.Code.PreRelease", "value": "true"}]),
        );
        assert_eq!(select(&sample(vec![flagged]), None), None);
        assert_eq!(select(&sample(vec![marked]), None), None);
    }

    #[test]
    fn respects_engine_minimum() {
        let mut stable = validated("1.0.200");
        stable.as_object_mut().unwrap().remove("targetPlatform");
        let data = sample(vec![stable]);
        assert_eq!(select(&data, Some("1.80.0")).as_deref(), Some("1.0.200"));
        assert_eq!(select(&data, Some("1.79.999")), None);
        assert_eq!(select(&data, Some("2.0.0")), None);
    }

    #[test]
    fn rejects_foreign_or_malformed_input() {
        let mut linux = validated("1.0.200");
        linux["targetPlatform"] = json!("linux-x64");
        assert_eq!(select(&sample(vec![linux]), None), None);
        assert_eq!(select(&sample(vec![validated("1.2")]), None), None);
        let mut wrong = sample(vec![validated("1.0.200")]);
        wrong["results"][0]["extensions"][0]["publisher"]["publisherName"] = json!("other");
        assert_eq!(select(&wrong, None), None);
        let mut wrong = sample(vec![validated("1.0.200")]);
        wrong["results"][0]["extensions"][0]["extensionName"] = json!("other");
        assert_eq!(select(&wrong, None), None);
    }
}
