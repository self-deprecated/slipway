import XCTest

/// Signed out, Clerk's own screen names Slipway and the shared account (ios/sign-in-words.sh changes Clerk's words).
final class SignInTests: XCTestCase {
    func testSignInNamesSlipway() {
        let app = XCUIApplication()
        app.launchArguments = ["-uiTestReset"]
        app.launch()
        XCTAssertTrue(app.staticTexts["Sign in to Slipway"].waitForExistence(timeout: 30))
        XCTAssertTrue(app.staticTexts["Use your Self Deprecated account."].exists)
        XCTAssertFalse(app.staticTexts["Continue to Self Deprecated"].exists)
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = "0-sign-in"
        shot.lifetime = .keepAlways
        add(shot)
    }
}
