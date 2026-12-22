import Foundation

/// Native iOS first-party endpoint allowlist matching endpointPolicy.ts.
public enum SeyruEndpointPolicy {
    public static let productionApiHost = "seyruu-api.varjiis.com"

    public static let allowedTurnUris: Set<String> = [
        "turns:coturn.varjiis.com:443?transport=tcp",
        "turn:coturn.varjiis.com:3478?transport=udp",
        "turn:coturn.varjiis.com:3478?transport=tcp",
    ]

    private static let allowedPathPrefixes = [
        "/healthz",
        "/readyz",
        "/v1/attestation/challenge",
        "/v1/routes",
        "/v1/challenges",
        "/v1/invites",
        "/v1/envelopes",
        "/v1/mux",
        "/v1/web-link",
        "/v1/stream",
        "/v1/acks",
        "/v1/blobs",
        "/v1/push",
        "/v1/calls",
        "/v1/turn",
        "/v1/reports",
    ]

    public static func validateApiUrl(_ rawUrl: String) -> URL? {
        guard !rawUrl.contains("@"),
              let url = URL(string: rawUrl),
              let scheme = url.scheme?.lowercased(),
              (scheme == "https" || scheme == "wss"),
              let host = url.host?.lowercased(),
              host == productionApiHost,
              !host.contains("xn--") else {
            return nil
        }
        if let port = url.port, port != 443 {
            return nil
        }
        let path = url.path
        guard allowedPathPrefixes.contains(where: { path == $0 || path.hasPrefix($0 + "/") }) else {
            return nil
        }
        return url
    }

    public static func isAllowedTurnUri(_ uri: String) -> Bool {
        return allowedTurnUris.contains(uri)
    }
}
