type Route = { type: unknown; payload: string; proxy: string }

// Show the policy targets, never infer working connectivity or geographic latency from rules.
export function routeSummary(
  mode: string | undefined,
  rules: readonly Route[] | undefined,
) {
  if (mode === 'direct') return { domestic: 'DIRECT', international: 'DIRECT' }
  if (mode === 'global') return { domestic: 'GLOBAL', international: 'GLOBAL' }
  if (mode !== 'rule' || !rules) return {}
  const target = (type: string, payload: string) =>
    rules.find((r) => r.type === type && r.payload.toLowerCase() === payload)
      ?.proxy
  return {
    domestic:
      target('GeoSite', 'cn') ??
      target('GeoIP', 'cn') ??
      target('DomainSuffix', 'cn'),
    international: target('GeoSite', 'geolocation-!cn'),
    fallback: rules.find((r) => r.type === 'Match')?.proxy,
  }
}
