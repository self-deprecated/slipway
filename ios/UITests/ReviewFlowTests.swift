import XCTest

/// Exercise the Havn sites from examples/havn through a real Slipway server, including buttons, links and SVGs.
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
        app.dismissKeyboardTip()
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
        XCTAssertTrue(preview("island-ferry").waitForExistence(timeout: 15), "paired: the inbox fills")
        snap("0c-paired")
    }

    func testInboxWhileAnotherServerIsUnreachable() throws {
        guard let stalled = ProcessInfo.processInfo.environment["SLIPWAY_STALLED_SERVER"] else {
            throw XCTSkip("needs SLIPWAY_STALLED_SERVER")
        }
        app.launchArguments = ["-uiTestReset", "-uiTestToken", token, "-uiTestServer", server, "-uiTestSecondServer", stalled]
        app.launch()
        let ferry = preview("island-ferry")
        XCTAssertTrue(ferry.waitForExistence(timeout: 8))
        XCTAssertTrue(app.staticTexts["Loading 127.0.0.1…"].exists, "the healthy server appears while the other is still loading")
        let warning = app.staticTexts.containing(NSPredicate(format: "label CONTAINS 'Check Tailscale'")).firstMatch
        XCTAssertTrue(warning.waitForExistence(timeout: 15))
        XCTAssertTrue(ferry.exists, "a timeout leaves the healthy server's inbox visible")
    }

    func testReviewLoop() throws {
        app.launchArguments = ["-uiTestReset", "-uiTestToken", token, "-uiTestServer", server]
        app.launch()
        let ferry = preview("island-ferry")
        XCTAssertTrue(ferry.waitForExistence(timeout: 20), "the inbox lists the deployed apps")
        XCTAssertTrue(preview("island-map").exists)
        XCTAssertTrue(ferry.label.contains("Can you check the new ticket flow"), "rows show the deploy message")
        snap("1-inbox")

        ferry.tap()
        let page = app.webViews.firstMatch
        let book = page.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Choose tickets'")).firstMatch
        XCTAssertTrue(book.waitForExistence(timeout: 20))
        app.buttons["markup"].tap()
        XCTAssertTrue(app.staticTexts["Tap what should change"].waitForExistence(timeout: 5))
        snap("2-markup")
        book.tap()
        XCTAssertTrue(app.staticTexts["#book"].waitForExistence(timeout: 10))
        XCTAssertFalse(page.staticTexts["Total"].exists, "Markup leaves the booking form closed")
        snap("3-selection")
        saveDraft("Show the total on the button so I know what I’m paying.", capture: "4-note-typed")
        page.images["Ferry sailing past the lighthouse on Hven"].tap()
        XCTAssertTrue(app.staticTexts["#crossing"].waitForExistence(timeout: 10))
        saveDraft("Use the night illustration after sunset.")

        app.buttons["Notes"].tap()
        XCTAssertTrue(app.staticTexts["Drafts"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label CONTAINS 'Show the total'")).firstMatch.exists)
        let screenshot = app.buttons["View full screenshot"].firstMatch
        XCTAssertTrue(screenshot.waitForExistence(timeout: 10))
        snap("5-notes-draft")
        screenshot.tap()
        XCTAssertTrue(app.descendants(matching: .any)["zoomedImage"].waitForExistence(timeout: 5))
        app.buttons["Close screenshot"].tap()
        app.buttons["sendUpdates"].tap()
        let sent = app.alerts["Sent 2 notes"]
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
        returnToInbox(expecting: "sailing-alerts")

        // A page's own link and button must be picked without navigation or form submission.
        preview("sailing-alerts").tap()
        let link = page.links.matching(NSPredicate(format: "label BEGINSWITH 'My tickets'")).firstMatch
        XCTAssertTrue(link.waitForExistence(timeout: 20))
        app.buttons["markup"].tap()
        link.tap()
        XCTAssertTrue(noteText.waitForExistence(timeout: 10), "the link was picked")
        app.navigationBars["Note"].buttons["Cancel"].tap()
        let save = page.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Save changes'")).firstMatch
        XCTAssertTrue(save.waitForExistence(timeout: 5), "the link didn't navigate")
        if save.frame.maxY > app.buttons["markup"].frame.minY { page.swipeUp() } // under the toolbar on smaller phones
        save.tap()
        XCTAssertTrue(app.staticTexts["#save"].waitForExistence(timeout: 10))
        XCTAssertFalse(page.staticTexts["Preferences saved"].exists, "the page's own handler never ran")
        snap("8-pick-button")
        saveDraft("Confirm which alerts are on.")
        returnToInbox(expecting: "harbor-pass")

        // --look-at opens the page the agent named.
        snap("9-inbox-after")
        preview("harbor-pass").tap()
        XCTAssertTrue(page.staticTexts["Boarding pass"].firstMatch.waitForExistence(timeout: 20))
        snap("10-look-at")
        returnToInbox(expecting: "island-map")

        // The SVG scales with the viewport. Its ferry marker is at (262, 181) in a 350 by 280 viewBox.
        preview("island-map").tap()
        let map = page.images["Hven cycle route"]
        XCTAssertTrue(map.waitForExistence(timeout: 20))
        app.buttons["markup"].tap()
        XCTAssertTrue(app.staticTexts["Tap what should change"].waitForExistence(timeout: 5))
        map.coordinate(withNormalizedOffset: CGVector(dx: 262.0 / 350, dy: 181.0 / 280)).tap()
        XCTAssertTrue(app.staticTexts["#ferry-stop"].waitForExistence(timeout: 10), "the note names the SVG element")
        snap("11-pick-svg")
        saveDraft("Label the pier so riders know where to return their bikes.")
    }

    private func preview(_ name: String) -> XCUIElement {
        app.descendants(matching: .any)["preview-\(name)"].firstMatch
    }

    private var noteText: XCUIElement {
        app.descendants(matching: .any)["noteText"].firstMatch
    }

    private func saveDraft(_ text: String, capture name: String? = nil) {
        XCTAssertTrue(noteText.waitForExistence(timeout: 10))
        noteText.tap()
        app.dismissKeyboardTip()
        noteText.typeText(text)
        if app.buttons["Done"].firstMatch.isHittable { app.buttons["Done"].firstMatch.tap() }
        if let name { snap(name) }
        app.navigationBars["Note"].buttons["Save draft"].tap()
        XCTAssertTrue(noteText.waitForNonExistence(timeout: 10))
    }

    /// On iPhone pops back to the inbox; on iPad reveals the sidebar if it's collapsed.
    private func returnToInbox(expecting appName: String) {
        let row = preview(appName)
        if row.exists && row.isHittable { return }
        let showSidebar = app.buttons["Show Sidebar"]
        if showSidebar.exists && showSidebar.isHittable {
            showSidebar.tap()
        } else {
            app.navigationBars.buttons.element(boundBy: 0).tap()
        }
        XCTAssertTrue(row.waitForExistence(timeout: 10), "inbox shows \(appName)")
    }

    private func snap(_ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}

extension XCUIApplication {
    /// A fresh Simulator's keyboard first offers a swipe-typing tip. Left up, it goes by itself later, and the keyboard
    /// with it for a moment, which moves whatever sits on the keyboard.
    func dismissKeyboardTip() {
        let tip = buttons["Continue"]
        if tip.waitForExistence(timeout: 2) { tip.tap() }
    }
}
