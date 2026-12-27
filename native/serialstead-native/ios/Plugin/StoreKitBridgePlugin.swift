import Foundation
import StoreKit
import Capacitor

@objc(StoreKitBridgePlugin)
public class StoreKitBridgePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "StoreKitBridgePlugin"
    public let jsName = "StoreKitBridge"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "isAvailable", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getProduct", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "purchase", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "restorePurchases", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "isUnlocked", returnType: CAPPluginReturnPromise)
    ]

    private static let syncUnlockProductID = "sync-unlock"

    private enum StoreKitBridgeError: LocalizedError {
        case productNotFound
        case failedVerification

        var errorDescription: String? {
            switch self {
            case .productNotFound:
                return "Product \(StoreKitBridgePlugin.syncUnlockProductID) was not found."
            case .failedVerification:
                return "The App Store transaction could not be verified."
            }
        }
    }

    @objc public func isAvailable(_ call: CAPPluginCall) {
        if #available(iOS 15.0, *) {
            self.resolve(call, ["available": true])
        } else {
            self.resolve(call, ["available": false])
        }
    }

    @objc public func getProduct(_ call: CAPPluginCall) {
        guard #available(iOS 15.0, *) else {
            self.resolve(call, ["product": NSNull()])
            return
        }

        Task {
            do {
                guard let product = try await self.fetchSyncUnlockProduct() else {
                    self.resolve(call, ["product": NSNull()])
                    return
                }
                self.resolve(call, [
                    "product": [
                        "id": product.id,
                        "displayName": product.displayName,
                        "displayPrice": product.displayPrice,
                        "description": product.description
                    ]
                ])
            } catch {
                self.reject(call, "Failed to load product: \(error.localizedDescription)", code: "PRODUCT_LOAD_FAILED", error: error)
            }
        }
    }

    @objc public func purchase(_ call: CAPPluginCall) {
        guard #available(iOS 15.0, *) else {
            self.resolve(call, ["unlocked": false, "available": false])
            return
        }

        Task {
            do {
                guard let product = try await self.fetchSyncUnlockProduct() else {
                    self.reject(call, "Product \(Self.syncUnlockProductID) is not available.", code: "PRODUCT_NOT_FOUND", error: StoreKitBridgeError.productNotFound)
                    return
                }

                let result = try await product.purchase()
                switch result {
                case .success(let verification):
                    let transaction = try self.verify(verification)
                    guard transaction.productID == Self.syncUnlockProductID else {
                        self.reject(call, "Unexpected product in purchase transaction.", code: "PRODUCT_MISMATCH")
                        return
                    }
                    await transaction.finish()
                    self.resolve(call, ["unlocked": true])
                case .userCancelled:
                    self.resolve(call, ["unlocked": false, "cancelled": true])
                case .pending:
                    self.resolve(call, ["unlocked": false, "pending": true])
                @unknown default:
                    self.resolve(call, ["unlocked": false])
                }
            } catch {
                self.reject(call, "Purchase failed: \(error.localizedDescription)", code: "PURCHASE_FAILED", error: error)
            }
        }
    }

    @objc public func restorePurchases(_ call: CAPPluginCall) {
        guard #available(iOS 15.0, *) else {
            self.resolve(call, ["unlocked": false])
            return
        }

        Task {
            do {
                try await AppStore.sync()
                let unlocked = await self.hasSyncUnlockEntitlement()
                self.resolve(call, ["unlocked": unlocked])
            } catch {
                self.reject(call, "Failed to restore purchases: \(error.localizedDescription)", code: "RESTORE_FAILED", error: error)
            }
        }
    }

    @objc public func isUnlocked(_ call: CAPPluginCall) {
        guard #available(iOS 15.0, *) else {
            self.resolve(call, ["unlocked": false])
            return
        }

        Task {
            let unlocked = await self.hasSyncUnlockEntitlement()
            self.resolve(call, ["unlocked": unlocked])
        }
    }

    @available(iOS 15.0, *)
    private func fetchSyncUnlockProduct() async throws -> Product? {
        let products = try await Product.products(for: [Self.syncUnlockProductID])
        return products.first(where: { $0.id == Self.syncUnlockProductID })
    }

    @available(iOS 15.0, *)
    private func verify<T>(_ result: VerificationResult<T>) throws -> T {
        switch result {
        case .unverified:
            throw StoreKitBridgeError.failedVerification
        case .verified(let safe):
            return safe
        }
    }

    @available(iOS 15.0, *)
    private func hasSyncUnlockEntitlement() async -> Bool {
        for await result in Transaction.currentEntitlements {
            guard case .verified(let transaction) = result else { continue }
            guard transaction.productID == Self.syncUnlockProductID else { continue }
            guard transaction.revocationDate == nil else { continue }
            return true
        }
        return false
    }

    private func resolve(_ call: CAPPluginCall, _ data: [String: Any]) {
        DispatchQueue.main.async {
            call.resolve(data)
        }
    }

    private func reject(_ call: CAPPluginCall, _ message: String, code: String, error: Error? = nil) {
        DispatchQueue.main.async {
            call.reject(message, code, error)
        }
    }
}
