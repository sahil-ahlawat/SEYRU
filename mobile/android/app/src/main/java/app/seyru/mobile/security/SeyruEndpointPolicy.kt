package app.seyru.mobile.security

import java.net.URI

/**
 * Native Android first-party endpoint allowlist matching endpointPolicy.ts.
 * Rejects userinfo, non-ASCII/punycode lookalikes, suffix tricks, raw IPs, non-443 ports, and cleartext.
 */
object SeyruEndpointPolicy {
    const val PRODUCTION_API_HOST = "seyruu-api.varjiis.com"

    val ALLOWED_TURN_URIS = setOf(
        "turns:coturn.varjiis.com:443?transport=tcp",
        "turn:coturn.varjiis.com:3478?transport=udp",
        "turn:coturn.varjiis.com:3478?transport=tcp",
    )

    private val ALLOWED_PATH_PREFIXES = listOf(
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
    )

    fun validateApiUri(rawUrl: String): URI {
        require(!rawUrl.contains("@")) { "Userinfo forbidden in endpoint URL" }
        val uri = URI(rawUrl)
        val scheme = uri.scheme?.lowercase() ?: error("Missing scheme")
        require(scheme == "https" || scheme == "wss") { "Cleartext scheme forbidden: $scheme" }
        val host = uri.host?.lowercase() ?: error("Missing host")
        require(host == PRODUCTION_API_HOST && !host.contains("xn--")) { "Untrusted host: $host" }
        require(uri.port == -1 || uri.port == 443) { "Unexpected port: ${uri.port}" }
        val path = uri.path ?: ""
        require(ALLOWED_PATH_PREFIXES.any { path == it || path.startsWith("$it/") }) {
            "Disallowed API path: $path"
        }
        return uri
    }

    fun isAllowedTurnUri(uri: String): Boolean = ALLOWED_TURN_URIS.contains(uri)
}
