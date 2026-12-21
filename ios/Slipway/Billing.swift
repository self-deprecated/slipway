import Foundation
import RevenueCat
import RevenueCatUI
import SwiftUI

/// The Self Deprecated membership, sold here through RevenueCat (project "Self Deprecated", entitlement `member`), with
/// the Clerk user ID as RevenueCat's app user ID, so it's the same membership in every Self Deprecated app. What's
/// unlocked follows the session token's `plan` claim, not RevenueCat: that's what the relay sees too
/// (docs/adr/0001-free-server-paid-app.md). A build without RevenueCat's public key sells nothing and locks nothing.
@MainActor
enum Billing {
    /// Whether this build sells the membership: it has RevenueCat's key, and RevenueCat is configured.
    private(set) static var available = false

    static let unavailable = "Purchases aren't available in this build."

    /// At launch, once.
    static func configure() {
        let key = Bundle.main.object(forInfoDictionaryKey: "RevenueCatAPIKey") as? String ?? ""
        guard !key.isEmpty, !Purchases.isConfigured else { return }
        Purchases.configure(withAPIKey: key)
        available = true
    }

    /// Purchases from here on are this account's. Until this succeeds, nothing may be bought or restored: RevenueCat
    /// would put it on whoever it knew before.
    static func logIn(_ userId: String) async throws {
        guard available, Purchases.shared.appUserID != userId else { return }
        _ = try await Purchases.shared.logIn(userId)
    }

    /// Signing out. RevenueCat refuses for an anonymous user, which is fine.
    static func logOut() async {
        guard available, !Purchases.shared.isAnonymous else { return }
        _ = try? await Purchases.shared.logOut()
    }

    static func restore(for userId: String) async throws {
        guard available else { throw BackendError(message: unavailable) }
        try await logIn(userId)
        _ = try await Purchases.shared.restorePurchases()
    }
}

/// RevenueCat's paywall for the current offering, or a plain line in a build that sells nothing. After a purchase or
/// restore the app waits for the membership to reach the account's session token.
struct Paywall: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    /// RevenueCat knows this account: only then is anything sold.
    @State private var ready = false
    @State private var failure: String?

    var body: some View {
        if Billing.available {
            Group {
                if ready {
                    PaywallView(displayCloseButton: true)
                        .onPurchaseCompleted { _ in purchased() }
                        .onRestoreCompleted { _ in purchased() }
                } else if let failure {
                    ContentUnavailableView {
                        Label("Couldn't open the store", systemImage: "exclamationmark.triangle")
                    } description: {
                        Text(failure)
                    } actions: {
                        Button("Try again") { Task { await identify() } }
                        Button("Close") { dismiss() }
                    }
                } else {
                    ProgressView()
                }
            }
            .task { await identify() }
        } else {
            NavigationStack {
                ContentUnavailableView {
                    Label("Self Deprecated membership", systemImage: "pencil.tip.crop.circle")
                } description: {
                    Text("Marking up apps and notifications come with a Self Deprecated membership. \(Billing.unavailable)")
                }
                .accessibilityIdentifier("purchasesUnavailable")
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) { Button("Close") { dismiss() } }
                }
            }
        }
    }

    private func identify() async {
        failure = nil
        guard let account = model.accountId else { return dismiss() }
        do {
            try await Billing.logIn(account)
            ready = true
        } catch {
            failure = error.localizedDescription
        }
    }

    private func purchased() {
        dismiss()
        Task { await model.purchased() }
    }
}
