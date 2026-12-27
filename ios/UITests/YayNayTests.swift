import XCTest

/// The Yay/Nay tab against a real Slipway server (scripts/ios-e2e.sh pushes a card with scripts/ios-e2e/clip.mp4, then
/// Havn's posters). Play a video, compare two images, pick one, then zoom into the next card.
final class YayNayTests: XCTestCase {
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

    func testVideoCardPlays() throws {
        app.launch()
        openYayNay()
        XCTAssertTrue(app.staticTexts["Does this clip land?"].waitForExistence(timeout: 20), "the pushed card shows")
        let time = app.staticTexts["videoTime"]
        let ready = time.waitForExistence(timeout: 20)
        snap("yaynay-video")
        let failure = app.staticTexts.containing(NSPredicate(format: "label BEGINSWITH %@", "Couldn't play the video")).firstMatch
        XCTAssertFalse(failure.exists, failure.exists ? failure.label : "")
        XCTAssertTrue(ready, "the clip loads")
        XCTAssertEqual(time.label, "0:03", "its length")

        app.buttons["Play"].tap()
        let moving = expectation(for: NSPredicate(format: "label BEGINSWITH '0:01 /' OR label BEGINSWITH '0:02 /'"), evaluatedWith: time)
        wait(for: [moving], timeout: 10)
        XCTAssertTrue(app.buttons["Pause"].exists, "a tap pauses it")
        snap("yaynay-video-playing")

        // Answered, the status line says where the answer is: the card has no thread, so it waits for its agent.
        app.buttons["Yay"].tap()
        let status = app.descendants(matching: .any)["deliveryStatus"]
        XCTAssertTrue(status.waitForExistence(timeout: 10), "the status line shows")
        XCTAssertTrue(status.label.hasPrefix("1 answer saved"), status.label)
        snap("yaynay-answered")

        // The history has it, with what was said.
        app.buttons["yaynayHistory"].tap()
        let row = app.staticTexts["Does this clip land?"]
        XCTAssertTrue(row.waitForExistence(timeout: 10), "the answer is in the history")
        XCTAssertTrue(app.staticTexts["Yay"].exists, "with the verdict")
        snap("yaynay-history")
        app.navigationBars["History"].buttons.element(boundBy: 0).tap()
    }

    /// Runs after testVideoCardPlays (tests run by name), whose card is first in the deck until it's answered.
    func testZoomingAnImage() throws {
        app.launch()
        openYayNay()
        let compare = app.staticTexts["Which poster belongs on the pier?"]
        XCTAssertTrue(compare.waitForExistence(timeout: 20))
        let inspect = app.buttons["inspectOption-moon"]
        XCTAssertTrue(inspect.waitForExistence(timeout: 10))
        inspect.tap()
        XCTAssertTrue(app.navigationBars["After dark"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.descendants(matching: .any)["zoomedImage"].waitForExistence(timeout: 10))
        snap("yaynay-inspect")
        app.buttons["Close"].tap()
        XCTAssertTrue(app.buttons["pickOption-sun"].waitForExistence(timeout: 5))
        snap("yaynay-compare")
        app.buttons["pickOption-moon"].tap()
        let question = app.staticTexts["Is the boarding time easy to spot?"]
        XCTAssertTrue(question.waitForExistence(timeout: 10), "the pushed card shows")
        let image = app.descendants(matching: .any)["zoomImage"]
        XCTAssertTrue(image.waitForExistence(timeout: 20), "the image loads")
        snap("yaynay-boarding")
        image.tap()

        let zoomed = app.descendants(matching: .any)["zoomedImage"]
        XCTAssertTrue(zoomed.waitForExistence(timeout: 5), "a tap opens it full screen")
        XCTAssertEqual(zoomed.value as? String, "100%", "it opens fitted")
        snap("yaynay-image-full-screen")
        zoomed.doubleTap()
        XCTAssertTrue(waitFor(zoomed, value: "300%"), "a double tap zooms in")
        snap("yaynay-image-zoomed")
        zoomed.doubleTap()
        XCTAssertTrue(waitFor(zoomed, value: "100%"), "and another zooms out")
        zoomed.pinch(withScale: 3, velocity: 2)
        XCTAssertTrue(waitFor(zoomed, value: "100%", not: true), "a pinch zooms in")

        app.buttons["closeImage"].tap()
        XCTAssertFalse(zoomed.waitForExistence(timeout: 2), "closed")
        XCTAssertTrue(question.exists, "back on the card")
    }

    private func openYayNay() {
        let tab = app.tabBars.buttons["Yay/Nay"]
        if tab.waitForExistence(timeout: 3) {
            tab.tap()
            return
        }
        let showSidebar = app.buttons["Show Sidebar"]
        if showSidebar.exists && showSidebar.isHittable { showSidebar.tap() }
        let sidebar = app.descendants(matching: .any)["yaynaySidebar"].firstMatch
        XCTAssertTrue(sidebar.waitForExistence(timeout: 10), "Yay/Nay sidebar item exists")
        sidebar.tap()
    }

    private func waitFor(_ element: XCUIElement, value: String, not: Bool = false) -> Bool {
        let format = not ? "value != %@" : "value == %@"
        let done = XCTNSPredicateExpectation(predicate: NSPredicate(format: format, value), object: element)
        return XCTWaiter.wait(for: [done], timeout: 5) == .completed
    }

    private func snap(_ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
