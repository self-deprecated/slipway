import XCTest

/// A notification as a server sends it through the relay: sealed with the key the app gave that server. The Simulator
/// doesn't run notification service extensions for pushes, so the app opens it the way the extension does
/// (PushStore.open) and says what it read. scripts/ios-e2e.sh seals it with Node, as src/push.ts does.
final class PushTests: XCTestCase {
    func testServersSealedNotificationOpens() throws {
        let env = ProcessInfo.processInfo.environment
        guard let server = env["SLIPWAY_SERVER"], let token = env["SLIPWAY_TOKEN"],
              let key = env["SLIPWAY_PUSH_KEY"], let sealed = env["SLIPWAY_PUSH_SEALED"]
        else { throw XCTSkip("needs SLIPWAY_SERVER, SLIPWAY_TOKEN, SLIPWAY_PUSH_KEY and SLIPWAY_PUSH_SEALED (scripts/ios-e2e.sh)") }
        let app = XCUIApplication()
        app.launchArguments = ["-uiTestReset", "-uiTestToken", token, "-uiTestServer", server, "-uiTestPushKey", key, "-uiTestOpen", sealed]
        app.launch()
        XCTAssertTrue(app.alerts["Island Ferry: Pushed through the relay"].waitForExistence(timeout: 20), "CryptoKit opened what Node sealed")
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = "11-push-opened"
        shot.lifetime = .keepAlways
        add(shot)
    }
}
