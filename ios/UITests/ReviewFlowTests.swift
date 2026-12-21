import XCTest

/// The review loop against a real Slipway server (scripts/ios-e2e.sh starts it, deploys the fixtures in
/// scripts/ios-e2e/ and passes SLIPWAY_SERVER and SLIPWAY_TOKEN): the inbox, Markup on an SVG diagram and on a page's
/// own links and buttons, a note, and Send updates.
final class ReviewFlowTests: XCTestCase {
    private var app: XCUIApplication!
    private var server = ""
    private var token = ""

    override func setUpWithError() throws {
        continueAfterFailure = false
        let env = ProcessInfo.processInfo.environment
        guard let server = env["SLIPWAY_SERVER"], let token = env["SLIPWAY_TOKEN"] else {
            throw XCTSkip("needs SLIPWAY_SERVER and SLIPWAY_TOKEN (scripts/ios-e2e.sh)")
        }
        self.server = server
        self.token = token
        app = XCUIApplication()
    }

    /// No servers yet: Add a server, with the address and a code from `slipway pair` (SLIPWAY_PAIR_CODE).
    func testPairingByHand() throws {
        guard let code = ProcessInfo.processInfo.environment["SLIPWAY_PAIR_CODE"] else { throw XCTSkip("needs SLIPWAY_PAIR_CODE") }
        app.launchArguments = ["-uiTestReset", "-uiTestToken", token]
        app.launch()
        XCTAssertTrue(app.staticTexts["No servers yet"].waitForExistence(timeout: 10))
        snap("0a-no-servers")
        app.buttons["Add a server"].tap()
        let address = app.textFields["serverAddress"]
        XCTAssertTrue(address.waitForExistence(timeout: 5))
        address.tap()
        dismissKeyboardTip()
        address.typeText(server)
        app.textFields["pairingCode"].tap()
        app.textFields["pairingCode"].typeText("WRONG234")
        app.navigationBars["Add a server"].buttons["Pair"].tap()
        XCTAssertTrue(app.staticTexts.containing(NSPredicate(format: "label CONTAINS[c] 'code'")).firstMatch.waitForExistence(timeout: 10),
                      "a wrong code says why")
        snap("0b-wrong-code")
        let field = app.textFields["pairingCode"]
        field.tap()
        field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 12) + code)
        app.navigationBars["Add a server"].buttons["Pair"].tap()
        XCTAssertTrue(app.staticTexts["diagram"].waitForExistence(timeout: 15), "paired: the inbox fills")
        snap("0c-paired")
    }

    func testReviewLoop() throws {
        app.launchArguments = ["-uiTestReset", "-uiTestToken", token, "-uiTestServer", server]
        app.launch()
        let diagram = app.staticTexts["diagram"]
        XCTAssertTrue(diagram.waitForExistence(timeout: 20), "the inbox lists the deployed apps")
        XCTAssertTrue(app.staticTexts["buttons"].exists)
        XCTAssertTrue(app.staticTexts["Which box should lead?"].exists, "rows show the deploy's -m message")
        snap("1-inbox")

        // An SVG shape in a diagram.
        diagram.tap()
        let page = app.webViews.firstMatch
        XCTAssertTrue(page.staticTexts["Architecture"].waitForExistence(timeout: 20), "the diagram loads")
        app.buttons["markup"].tap()
        XCTAssertTrue(app.staticTexts["Tap what should change"].waitForExistence(timeout: 5))
        snap("2-markup")
        // box-b is at (150…250, 160…220) in the page, which starts at the web view's top-left.
        page.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 200, dy: 190)).tap()
        let noteText = app.textFields["noteText"].exists ? app.textFields["noteText"] : app.textViews["noteText"]
        XCTAssertTrue(noteText.waitForExistence(timeout: 10), "a tap opens the note sheet")
        XCTAssertTrue(app.staticTexts["#box-b"].waitForExistence(timeout: 5), "the note names the SVG element")
        dismissKeyboardTip()
        snap("3-pick-svg")
        noteText.typeText("This should be bigger")
        snap("4-note-typed")
        app.navigationBars["Note"].buttons["Save"].tap()
        XCTAssertTrue(noteText.waitForNonExistence(timeout: 10))

        // The note is a draft until Send updates.
        app.buttons["Notes"].tap()
        XCTAssertTrue(app.staticTexts["This should be bigger"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["Drafts"].exists)
        snap("5-notes-draft")
        app.buttons["sendUpdates"].tap()
        let sent = app.alerts["Sent 1 note"]
        XCTAssertTrue(sent.waitForExistence(timeout: 10))
        snap("6-sent")
        sent.buttons["OK"].tap()
        XCTAssertTrue(app.staticTexts["Waiting for the agent"].waitForExistence(timeout: 5))
        snap("7-notes-sent")
        let notesDone = app.navigationBars["Notes"].buttons["Done"]
        if notesDone.exists {
            notesDone.tap()
        } else {
            app.buttons["Notes"].tap()
        }
        returnToInbox(expecting: "buttons")

        // A page's own link and button: in Markup a tap picks them instead of using them.
        XCTAssertTrue(app.staticTexts["buttons"].waitForExistence(timeout: 10))
        app.staticTexts["buttons"].tap()
        let buttonsPage = app.webViews.firstMatch
        XCTAssertTrue(buttonsPage.staticTexts["Buttons"].waitForExistence(timeout: 20))
        app.buttons["markup"].tap()
        buttonsPage.links["Go elsewhere"].tap()
        XCTAssertTrue(noteText.waitForExistence(timeout: 10), "the link was picked")
        app.navigationBars["Note"].buttons["Cancel"].tap()
        XCTAssertTrue(buttonsPage.staticTexts["Buttons"].waitForExistence(timeout: 5), "the link didn't navigate")
        XCTAssertFalse(buttonsPage.staticTexts["Elsewhere"].exists)
        buttonsPage.buttons["Save changes"].tap()
        XCTAssertTrue(noteText.waitForExistence(timeout: 10), "the button was picked")
        XCTAssertTrue(app.staticTexts["Save changes"].waitForExistence(timeout: 5))
        XCTAssertFalse(buttonsPage.staticTexts["Saved!"].exists, "the page's own handler never ran")
        snap("8-pick-button")
        noteText.typeText("Make this green")
        app.navigationBars["Note"].buttons["Save"].tap()
        XCTAssertTrue(noteText.waitForNonExistence(timeout: 10))
        returnToInbox(expecting: "settings-demo")

        // --look-at opens the page the agent named.
        XCTAssertTrue(app.staticTexts["settings-demo"].waitForExistence(timeout: 10))
        snap("9-inbox-after")
        app.staticTexts["settings-demo"].tap()
        XCTAssertTrue(app.webViews.firstMatch.staticTexts["Settings page"].waitForExistence(timeout: 20))
        snap("10-look-at")
    }

    /// On iPhone pops back to the inbox; on iPad reveals the sidebar if it's collapsed.
    private func returnToInbox(expecting appName: String) {
        let row = app.staticTexts[appName]
        if row.exists && row.isHittable { return }
        let showSidebar = app.buttons["Show Sidebar"]
        if showSidebar.exists && showSidebar.isHittable {
            showSidebar.tap()
        } else {
            app.navigationBars.buttons.element(boundBy: 0).tap()
        }
        XCTAssertTrue(row.waitForExistence(timeout: 10), "inbox shows \(appName)")
    }

    /// A fresh Simulator's keyboard first offers a swipe-typing tip over the sheet.
    private func dismissKeyboardTip() {
        let tip = app.buttons["Continue"]
        if tip.waitForExistence(timeout: 2) { tip.tap() }
    }

    private func snap(_ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
