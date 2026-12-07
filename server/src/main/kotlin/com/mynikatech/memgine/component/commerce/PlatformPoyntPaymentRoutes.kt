package com.mynikatech.memgine.component.commerce

import com.mynikatech.memgine.exception.BadRequestException
import com.mynikatech.memgine.model.common.ApiResponse
import com.mynikatech.memgine.net.dto.IntegrationConfigurationWriteDto
import com.mynikatech.memgine.net.dto.PlatformPoyntPaymentWriteDto
import com.mynikatech.memgine.net.dto.PlatformPoyntTerminalBindingWriteDto
import com.mynikatech.memgine.net.dto.OrganizationPoyntTerminalBindingWriteDto
import com.mynikatech.memgine.net.dto.PoyntStoreTerminalAssignmentWriteDto
import com.mynikatech.memgine.net.dto.PoyntApplePayRegistrationRequestDto
import com.mynikatech.memgine.net.dto.PoyntApplePayArtifactRequestDto
import com.mynikatech.memgine.net.dto.PoyntApplePayCapabilityRequestDto
import com.mynikatech.memgine.security.authenticatedPrincipal
import io.ktor.http.HttpStatusCode
import io.ktor.http.ContentType
import io.ktor.server.plugins.callid.callId
import io.ktor.server.request.receive
import io.ktor.server.response.respond
import io.ktor.server.response.respondText
import io.ktor.server.routing.Route
import io.ktor.server.routing.delete
import io.ktor.server.routing.get
import io.ktor.server.routing.post
import io.ktor.server.routing.put
import io.ktor.server.routing.route

fun Route.platformPoyntPaymentRoutes(
    service: PlatformPoyntPaymentService,
    terminalBindings: PlatformPoyntTerminalBindingService
) {
    route("/platform/payment-configurations") {
        get { call.respond(ApiResponse.success(service.list(call.authenticatedPrincipal().userId), call.callId)) }
        post("/integrations") {
            val request = call.receive<IntegrationConfigurationWriteDto>()
            call.respond(
                HttpStatusCode.Created,
                ApiResponse.success(
                    service.saveIntegrationShell(
                        requiredPoyntId(call.request.queryParameters["organizationId"]),
                        request,
                        true,
                        call.authenticatedPrincipal().userId
                    ),
                    call.callId
                )
            )
        }
        put("/integrations/{integrationId}") {
            val integrationId = requiredPoyntId(call.parameters["integrationId"])
            val request = call.receive<IntegrationConfigurationWriteDto>()
            if (request.id != integrationId) throw BadRequestException("Integration id does not match path")
            call.respond(
                ApiResponse.success(
                    service.saveIntegrationShell(
                        requiredPoyntId(call.request.queryParameters["organizationId"]),
                        request,
                        false,
                        call.authenticatedPrincipal().userId
                    ),
                    call.callId
                )
            )
        }
        route("/poynt") {
            get("/credential-profiles") {
                call.respond(ApiResponse.success(service.credentialProfiles(call.authenticatedPrincipal().userId), call.callId))
            }
            put("/{integrationId}") {
                call.respond(ApiResponse.success(service.save(requiredPoyntId(call.parameters["integrationId"]), call.receive<PlatformPoyntPaymentWriteDto>(), call.authenticatedPrincipal().userId), call.callId))
            }
            post("/{integrationId}/test-connection") {
                call.respond(ApiResponse.success(service.verify(requiredPoyntId(call.parameters["integrationId"]), call.authenticatedPrincipal().userId), call.callId))
            }
            get("/{integrationId}/stores-test") {
                call.respond(ApiResponse.success(
                    service.storesDiagnostic(requiredPoyntId(call.parameters["integrationId"]), call.authenticatedPrincipal().userId),
                    call.callId
                ))
            }
            get("/{integrationId}/apple-pay-registration-test") {
                call.respond(ApiResponse.success(
                    service.applePayRegistrationDiagnostic(
                        requiredPoyntId(call.parameters["integrationId"]), call.authenticatedPrincipal().userId
                    ),
                    call.callId
                ))
            }
            get("/{integrationId}/apple-pay-domain-association-file") {
                call.respondText(
                    service.applePayDomainAssociationFile(
                        requiredPoyntId(call.parameters["integrationId"]), call.authenticatedPrincipal().userId
                    ),
                    ContentType.Text.Plain
                )
            }
            get("/{integrationId}/apple-pay-readiness") {
                call.respond(ApiResponse.success(
                    service.applePayReadiness(
                        requiredPoyntId(call.parameters["integrationId"]), call.authenticatedPrincipal().userId
                    ),
                    call.callId
                ))
            }
            get("/{integrationId}/apple-pay") {
                call.respond(ApiResponse.success(
                    service.applePayConfiguration(
                        requiredPoyntId(call.parameters["integrationId"]), call.authenticatedPrincipal().userId
                    ),
                    call.callId
                ))
            }
            post("/{integrationId}/apple-pay/retrieve") {
                call.respond(ApiResponse.success(
                    service.retrieveOrReuseApplePayAssociation(
                        requiredPoyntId(call.parameters["integrationId"]), call.authenticatedPrincipal().userId
                    ), call.callId
                ))
            }
            post("/{integrationId}/apple-pay/refresh") {
                call.respond(ApiResponse.success(
                    service.refreshApplePayAssociation(
                        requiredPoyntId(call.parameters["integrationId"]), call.authenticatedPrincipal().userId
                    ), call.callId
                ))
            }
            post("/{integrationId}/apple-pay/approve") {
                val request = call.receive<PoyntApplePayArtifactRequestDto>()
                val artifactId = request.artifactId?.trim()?.takeIf { it.isNotEmpty() }
                    ?: throw BadRequestException("Apple Pay artifact id is required")
                call.respond(ApiResponse.success(
                    service.approveApplePayAssociation(
                        requiredPoyntId(call.parameters["integrationId"]), artifactId, call.authenticatedPrincipal().userId
                    ), call.callId
                ))
            }
            post("/{integrationId}/apple-pay/publish-and-verify") {
                val request = call.receive<PoyntApplePayArtifactRequestDto>()
                val artifactId = request.artifactId?.trim()?.takeIf { it.isNotEmpty() }
                    ?: throw BadRequestException("Apple Pay artifact id is required")
                call.respond(ApiResponse.success(
                    service.publishAndVerifyApplePayAssociation(
                        requiredPoyntId(call.parameters["integrationId"]), artifactId, call.authenticatedPrincipal().userId
                    ), call.callId
                ))
            }
            post("/{integrationId}/apple-pay-registration") {
                val request = call.receive<PoyntApplePayRegistrationRequestDto>()
                call.respond(ApiResponse.success(
                    service.registerApplePayDomain(
                        requiredPoyntId(call.parameters["integrationId"]),
                        request.confirmed,
                        call.authenticatedPrincipal().userId
                    ), call.callId
                ))
            }
            put("/{integrationId}/apple-pay/capability") {
                val request = call.receive<PoyntApplePayCapabilityRequestDto>()
                call.respond(ApiResponse.success(
                    service.setApplePayCapability(
                        requiredPoyntId(call.parameters["integrationId"]), request.enabled, call.authenticatedPrincipal().userId
                    ), call.callId
                ))
            }
            get("/{integrationId}/terminals") {
                call.respond(ApiResponse.success(
                    terminalBindings.list(requiredPoyntId(call.parameters["integrationId"]), call.authenticatedPrincipal().userId),
                    call.callId
                ))
            }
            get("/{integrationId}/devices-test") {
                val storeId =
                    call.request.queryParameters["storeId"]
                        ?: throw BadRequestException(
                            "Poynt Store ID is required"
                        )

                call.respond(
                    ApiResponse.success(
                        service.devicesDiagnostic(
                            requiredPoyntId(
                                call.parameters["integrationId"]
                            ),
                            storeId,
                            call.authenticatedPrincipal().userId
                        ),
                        call.callId
                    )
                )
            }
            post("/{integrationId}/terminals") {
                call.respond(HttpStatusCode.Created, ApiResponse.success(
                    terminalBindings.save(
                        requiredPoyntId(call.parameters["integrationId"]),
                        null,
                        call.receive<PlatformPoyntTerminalBindingWriteDto>(),
                        true,
                        call.authenticatedPrincipal().userId
                    ),
                    call.callId
                ))
            }
            put("/{integrationId}/terminals/{bindingId}") {
                call.respond(ApiResponse.success(
                    terminalBindings.save(
                        requiredPoyntId(call.parameters["integrationId"]),
                        requiredPoyntId(call.parameters["bindingId"]),
                        call.receive<PlatformPoyntTerminalBindingWriteDto>(),
                        false,
                        call.authenticatedPrincipal().userId
                    ),
                    call.callId
                ))
            }
            delete("/{integrationId}/terminals/{bindingId}") {
                call.respond(ApiResponse.success(
                    terminalBindings.deactivate(
                        requiredPoyntId(call.parameters["integrationId"]),
                        requiredPoyntId(call.parameters["bindingId"]),
                        call.authenticatedPrincipal().userId
                    ),
                    call.callId
                ))
            }
        }
    }
}

fun Route.organizationPoyntPaymentSummaryRoutes(
    service: PlatformPoyntPaymentService,
    terminalBindings: OrganizationPoyntTerminalBindingService,
    operationalDiscovery: PoyntOperationalDiscoveryService
) {
    route("/organizations/{organizationId}/commerce/poynt-payment-summaries") {
        get {
            call.respond(ApiResponse.success(service.summaries(requiredPoyntId(call.parameters["organizationId"]), call.authenticatedPrincipal().userId), call.callId))
        }
        route("/{integrationId}/terminals") {
            get {
                call.respond(ApiResponse.success(
                    terminalBindings.list(
                        requiredPoyntId(call.parameters["organizationId"]),
                        requiredPoyntId(call.parameters["integrationId"]),
                        call.authenticatedPrincipal().userId
                    ), call.callId
                ))
            }
            post {
                call.respond(HttpStatusCode.Created, ApiResponse.success(
                    terminalBindings.save(
                        requiredPoyntId(call.parameters["organizationId"]),
                        requiredPoyntId(call.parameters["integrationId"]), null,
                        call.receive<OrganizationPoyntTerminalBindingWriteDto>(), true,
                        call.authenticatedPrincipal().userId
                    ), call.callId
                ))
            }
            put("/{bindingId}") {
                call.respond(ApiResponse.success(
                    terminalBindings.save(
                        requiredPoyntId(call.parameters["organizationId"]),
                        requiredPoyntId(call.parameters["integrationId"]),
                        requiredPoyntId(call.parameters["bindingId"]),
                        call.receive<OrganizationPoyntTerminalBindingWriteDto>(), false,
                        call.authenticatedPrincipal().userId
                    ), call.callId
                ))
            }
            delete("/{bindingId}") {
                call.respond(ApiResponse.success(
                    terminalBindings.deactivate(
                        requiredPoyntId(call.parameters["organizationId"]),
                        requiredPoyntId(call.parameters["integrationId"]),
                        requiredPoyntId(call.parameters["bindingId"]),
                        call.authenticatedPrincipal().userId
                    ), call.callId
                ))
            }
        }
    }

    route("/organizations/{organizationId}/integrations/{integrationId}/poynt") {
        get("/stores") {
            call.respond(ApiResponse.success(
                operationalDiscovery.stores(requiredPoyntId(call.parameters["organizationId"]), requiredPoyntId(call.parameters["integrationId"]), call.authenticatedPrincipal().userId),
                call.callId
            ))
        }
        get("/stores/{poyntStoreId}/terminals") {
            call.respond(ApiResponse.success(
                operationalDiscovery.terminals(requiredPoyntId(call.parameters["organizationId"]), requiredPoyntId(call.parameters["integrationId"]), requiredPoyntId(call.parameters["poyntStoreId"]), call.authenticatedPrincipal().userId),
                call.callId
            ))
        }
        get("/store-configurations") {
            call.respond(ApiResponse.success(
                operationalDiscovery.configurations(requiredPoyntId(call.parameters["organizationId"]), requiredPoyntId(call.parameters["integrationId"]), call.authenticatedPrincipal().userId),
                call.callId
            ))
        }
        post("/store-configurations") {
            call.respond(HttpStatusCode.Created, ApiResponse.success(
                operationalDiscovery.save(requiredPoyntId(call.parameters["organizationId"]), requiredPoyntId(call.parameters["integrationId"]), call.receive<PoyntStoreTerminalAssignmentWriteDto>(), call.authenticatedPrincipal().userId),
                call.callId
            ))
        }
        route("/catalog-lifecycle") {
            get("/discover") {
                call.respond(ApiResponse.success(operationalDiscovery.discoverLifecycleCatalog(
                    requiredPoyntId(call.parameters["organizationId"]), requiredPoyntId(call.parameters["integrationId"]),
                    requiredPoyntId(call.request.queryParameters["storeId"]), call.authenticatedPrincipal().userId
                ), call.callId))
            }
            get("/{catalogId}/review") {
                call.respond(ApiResponse.success(operationalDiscovery.previewLifecycleProducts(
                    requiredPoyntId(call.parameters["organizationId"]), requiredPoyntId(call.parameters["integrationId"]),
                    requiredPoyntId(call.parameters["catalogId"]), requiredPoyntId(call.request.queryParameters["storeId"]),
                    requiredPoyntId(call.request.queryParameters["action"]), call.authenticatedPrincipal().userId
                ), call.callId))
            }
            post("/{catalogId}/apply") {
                call.respond(ApiResponse.success(operationalDiscovery.applyLifecycleProducts(
                    requiredPoyntId(call.parameters["organizationId"]), requiredPoyntId(call.parameters["integrationId"]),
                    requiredPoyntId(call.parameters["catalogId"]), call.receive<CatalogLifecycleProviderApplyRequest>(),
                    call.authenticatedPrincipal().userId
                ), call.callId))
            }
        }
    }
}

private fun requiredPoyntId(value: String?): String = value?.takeIf { it.isNotBlank() }
    ?: throw BadRequestException("Required id is missing")
