package com.mynikatech.memgine.component.commerce

import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.file.Files
import java.nio.file.Path
import java.time.Duration
import java.util.Properties
import kotlinx.serialization.json.*

/** DEV-only native API session. Credentials are read from a local file, never logged. */
class MemgineDevTestSession private constructor(
    private val client: HttpClient,
    private val token: String,
    val organizationId: String,
) : AutoCloseable {
    fun get(path: String): JsonElement = request(client, "GET", path, null, token)
    fun post(path: String, body: JsonObject = buildJsonObject {}): JsonElement =
        request(client, "POST", path, body, token)

    override fun close() {
        runCatching { post("/api/v1/auth/logout") }.onFailure {
            println("DEV test logout failed; session will expire normally")
        }
    }

    companion object {
        private const val BASE = "https://api-memgine-dev.mynikatech.in"
        private val adminCapabilities = setOf("BUSINESS_OWNER_ACCESS", "ORG_ADMIN_ACCESS")

        fun login(): MemgineDevTestSession {
            val repoRoot = generateSequence(
                Path.of("").toAbsolutePath().normalize()
            ) { it.parent }
                .firstOrNull {
                    Files.isRegularFile(it.resolve("gradlew.bat")) &&
                    Files.isRegularFile(it.resolve("settings.gradle.kts"))
                }
                ?: error("Unable to locate Memgine repository root")

            val path = repoRoot.resolve(".local/dev-test.properties")
            check(Files.isRegularFile(path)) { "Create local DEV test configuration: $path" }
            val config = Properties().apply { Files.newBufferedReader(path).use { load(it) } }
            fun required(key: String) = config.getProperty(key)?.trim()?.takeIf { it.isNotEmpty() }
                ?: error("Missing DEV test configuration key: $key")
            val phone = required("phone")
            val region = required("regionCode")
            val client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(15))
                .followRedirects(HttpClient.Redirect.NEVER).build()
            val identity = buildJsonObject { put("phone", phone); put("regionCode", region) }
            val login = when (config.getProperty("loginMode", "password").trim().lowercase()) {
                "password" -> request(client, "POST", "/api/v1/auth/password/login", buildJsonObject {
                    identity.forEach { (k, v) -> put(k, v) }
                    put("password", config.getProperty("password")?.takeIf { it.isNotBlank() }
                        ?: error("Missing DEV test configuration key: password"))
                }, null)
                "mock-otp" -> {
                    // Explicit opt-in: the request can trigger delivery if DEV mock mode is misconfigured.
                    check(config.getProperty("allowOtpRequest") == "true") { "Set allowOtpRequest=true only for a dedicated DEV test account with mock OTP enabled" }
                    val challenge = request(client, "POST", "/api/v1/auth/otp/request", identity, null).jsonObject
                    val code = challenge.string("devCode") ?: error("DEV mock OTP not exposed; stopping without verification")
                    val id = challenge.string("challengeId") ?: error("OTP challenge ID missing")
                    request(client, "POST", "/api/v1/auth/otp/verify", buildJsonObject {
                        put("challengeId", id); put("otp", code)
                    }, null)
                }
                else -> error("loginMode must be password or mock-otp")
            }.jsonObject
            val token = login.string("sessionToken") ?: error("Native login returned no session token")
            try {
                val session = request(client, "GET", "/api/v1/auth/session", null, token).jsonObject
                val candidates = (session["access"] as? JsonArray).orEmpty().mapNotNull { it as? JsonObject }
                    .filter { access -> (access["capabilities"] as? JsonArray).orEmpty().any {
                        (it as? JsonPrimitive)?.contentOrNull in adminCapabilities
                    } && access.string("organizationId") != null }
                val requestedId = config.getProperty("organizationId")
                    ?.trim()?.takeIf { it.isNotEmpty() }

                val requestedName = config.getProperty("organizationName")
                    ?.trim()?.takeIf { it.isNotEmpty() }

                val selected = candidates.filter { access ->
                    when {
                        requestedId != null ->
                            access.string("organizationId") == requestedId

                        requestedName != null ->
                            access.string("organizationName")
                                .equals(requestedName, ignoreCase = true)

                        else -> true
                    }
                }.mapNotNull {
                    it.string("organizationId")
                }.distinct()

                check(selected.size == 1) {
                    "Expected exactly one authorized DEV organization; " +
                        "set organizationId or organizationName in local config " +
                        "(matches=${selected.size})"
                }
                val org = selected.single()
                require(org.matches(Regex("[A-Za-z0-9_-]{1,100}"))) { "Invalid organization ID" }
                println("DEV session authenticated | organizationId=$org")
                return MemgineDevTestSession(client, token, org)
            } catch (e: Exception) {
                runCatching { request(client, "POST", "/api/v1/auth/logout", buildJsonObject {}, token) }
                throw e
            }
        }

        private fun request(client: HttpClient, method: String, path: String, body: JsonObject?, token: String?): JsonElement {
            require(path.startsWith("/api/v1/") && !path.contains("..") && !path.contains('\\')) { "Invalid DEV API path" }
            val uri = URI.create(BASE + path)
            require(uri.scheme == "https" && uri.host == "api-memgine-dev.mynikatech.in")
            val builder = HttpRequest.newBuilder(uri).timeout(Duration.ofSeconds(90))
                .header("Accept", "application/json").header("X-Memgine-Client", "native")
            if (token != null) builder.header("X-Memgine-Session", token)
            when (method) {
                "GET" -> builder.GET()
                "POST" -> builder.header("Content-Type", "application/json").POST(HttpRequest.BodyPublishers.ofString((body ?: buildJsonObject {}).toString()))
                else -> error("Unsupported test method")
            }
            val response = client.send(builder.build(), HttpResponse.BodyHandlers.ofString())
            println("$method $path HTTP ${response.statusCode()}")
            check(response.statusCode() in 200..299) { "DEV API request failed: $method $path HTTP ${response.statusCode()}" }
            val envelope = Json.parseToJsonElement(response.body()).jsonObject
            check((envelope["success"] as? JsonPrimitive)?.booleanOrNull == true) { "DEV API returned failure: $method $path" }
            return envelope["data"]?.takeUnless { it == JsonNull } ?: error("DEV API returned no data: $method $path")
        }

        private fun JsonObject.string(key: String): String? = (this[key] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }
    }
}
