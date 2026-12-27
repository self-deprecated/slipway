import XCTest

/// The Copy tab against a real Slipway server: scripts/ios-e2e.sh puts a LinkedIn post up with `slipway copy new`
/// and leaves an agent in `slipway copy wait`, which revises the post once it has the markup. Here: a comment on
/// words (selected, then Comment in the edit menu, written in the bar at the bottom), a note on the whole post, Send now, and the revision arriving.
final class CopyTests: XCTestCase {
    private var app: XCUIApplication!

    override func setUpWithError() throws {
        continueAfterFailure = false
        let env = ProcessInfo.processInfo.environment
        guard let server = env["SLIPWAY_SERVER"], let token = env["SLIPWAY_TOKEN"] else {
            throw XCTSkip("needs SLIPWAY_SERVER and SLIPWAY_TOKEN (scripts/ios-e2e.sh)")
        }
        app = XCUIApplication()
        app.launchArguments = ["-uiTestReset", "-uiTestToken", token, "-uiTestServer", server]
    }

    func testMarkingUpCopy() throws {
        app.launch()
        openCopy()
        let row = app.descendants(matching: .any)["copyRow-night-sailings"].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 20), "the agent's post is listed")
        row.tap()

        let text = app.textViews["copyText"]
        XCTAssertTrue(text.waitForExistence(timeout: 15), "the post shows")
        let status = app.descendants(matching: .any)["copyStatus"].firstMatch
        XCTAssertTrue(status.waitForExistence(timeout: 10))
        XCTAssertTrue(status.label.hasPrefix("Revision 1 is in"), status.label)
        snap("copy-1-post")

        // Select the opening word. The center of a multiline post can land on a blank line or the feed marker.
        let firstWord = text.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 18, dy: 11))
        firstWord.doubleTap()
        let menuEntry = NSPredicate(format: "label == 'Comment' AND (elementType == %d OR elementType == %d)",
                                    XCUIElement.ElementType.menuItem.rawValue, XCUIElement.ElementType.button.rawValue)
        let comment = app.descendants(matching: .any).matching(menuEntry).firstMatch
        XCTAssertTrue(comment.waitForExistence(timeout: 5), "the edit menu offers Comment")
        snap("copy-2-menu")
        comment.tap()
        let field = app.descendants(matching: .any)["copyMarkField"].firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Too salesy"].exists, "a new comment offers quick replies")
        field.tap()
        field.typeText("Too formal")
        XCTAssertFalse(app.buttons["Too salesy"].exists, "quick replies go once something's typed, so a tap can't replace it")
        XCTAssertTrue(text.isHittable, "the comment is written in the bar: the text stays in view")
        snap("copy-2b-commenting")
        app.buttons["copySaveMark"].tap()

        // A note on the whole post.
        let note = app.descendants(matching: .any)["copyNoteField"].firstMatch
        XCTAssertTrue(note.waitForExistence(timeout: 5))
        note.tap()
        note.typeText("Lead with the sunset")
        app.buttons["Add"].tap()
        XCTAssertTrue(waitFor(status, prefix: ["Sends in", "2 drafts"]), status.label)
        let keyboardGone = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: app.keyboards.firstMatch)
        XCTAssertEqual(XCTWaiter.wait(for: [keyboardGone], timeout: 5), .completed, "the keyboard goes once the note is added")
        snap("copy-3-drafted")

        // Sent now, the agent picks it up and its revision plays in.
        app.buttons["Send now"].tap()
        XCTAssertTrue(waitFor(status, prefix: ["Agent is revising", "Sending", "Waiting for the agent", "Revision 2"]), status.label)
        snap("copy-4-sent")
        XCTAssertTrue(waitFor(status, prefix: ["Revision 2"], timeout: 30), "the agent's revision arrives: \(status.label)")
        snap("copy-5-arriving")
        XCTAssertTrue(waitFor(status, prefix: ["Revision 2 is in"], timeout: 15), status.label)
        let revision = app.descendants(matching: .any)["copyRevision"].firstMatch
        XCTAssertTrue(revision.label.contains("Lead with the sunset and the new time"), "with its summary: \(revision.label)")
        snap("copy-6-revised")
        let toggle = app.buttons["toggleChanges"]
        XCTAssertTrue(toggle.waitForExistence(timeout: 5))
        toggle.tap()
        XCTAssertEqual(toggle.label, "Show changes")
        snap("copy-7-clean")
        toggle.tap()
        XCTAssertEqual(toggle.label, "Hide changes")
        let lead = app.links.matching(NSPredicate(format: "label BEGINSWITH 'Stay for the sunset'")).firstMatch
        XCTAssertTrue(lead.waitForExistence(timeout: 5))
        lead.tap()
        let reason = app.staticTexts["Give riders a reason to take the later boat."]
        XCTAssertTrue(reason.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["copyPutBack"].isHittable)
        snap("copy-8-why")
        app.buttons["Close"].tap()
        XCTAssertTrue(reason.waitForNonExistence(timeout: 5))
    }

    private func openCopy() {
        let tab = app.tabBars.buttons["Copy"]
        if tab.waitForExistence(timeout: 3) {
            tab.tap()
            return
        }
        // iPad: the post is in the sidebar's Copy section.
        let showSidebar = app.buttons["Show Sidebar"]
        if showSidebar.exists && showSidebar.isHittable { showSidebar.tap() }
    }

    private func waitFor(_ element: XCUIElement, prefix: [String], timeout: TimeInterval = 10) -> Bool {
        let format = prefix.map { _ in "label BEGINSWITH %@" }.joined(separator: " OR ")
        let done = XCTNSPredicateExpectation(predicate: NSPredicate(format: format, argumentArray: prefix), object: element)
        return XCTWaiter.wait(for: [done], timeout: timeout) == .completed
    }

    private func snap(_ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
