import XCTest
@testable import Seyru

final class SeyruViewerGuardFSMTests: XCTestCase {
    func testRejectsStaleCallbacksAndLocksOnMultiFace() {
        var now: TimeInterval = 100.0
        var purges = 0
        let fsm = SeyruViewerGuardFSM(
            clockSeconds: { now },
            onPurgeSensitiveState: { purges += 1 }
        )

        XCTAssertEqual(fsm.snapshot().state, .locked)
        let gen1 = fsm.beginBiometricAuth()
        XCTAssertFalse(fsm.onBiometricSuccess(callbackGeneration: gen1 - 1))
        XCTAssertTrue(fsm.onBiometricSuccess(callbackGeneration: gen1))
        XCTAssertEqual(fsm.snapshot().state, .checking)

        fsm.onFaceCountSample(callbackGeneration: gen1, faceCount: 1)
        fsm.onFaceCountSample(callbackGeneration: gen1, faceCount: 1)
        XCTAssertEqual(fsm.snapshot().state, .visible)

        fsm.onFaceCountSample(callbackGeneration: gen1, faceCount: 2)
        XCTAssertEqual(fsm.snapshot().state, .locked)
        XCTAssertEqual(fsm.snapshot().lastReason, .multipleFaces)
        XCTAssertGreaterThan(purges, 0)

        let gen2 = fsm.beginBiometricAuth()
        XCTAssertTrue(fsm.onBiometricSuccess(callbackGeneration: gen2))
        fsm.onFaceCountSample(callbackGeneration: gen2, faceCount: 1)
        fsm.onFaceCountSample(callbackGeneration: gen2, faceCount: 1)
        now += 0.450
        fsm.tickWatchdog()
        XCTAssertEqual(fsm.snapshot().state, .locked)
        XCTAssertEqual(fsm.snapshot().lastReason, .staleFrame)
    }

    func testEnforcesMaximum60SecondWindow() {
        var now: TimeInterval = 100.0
        let fsm = SeyruViewerGuardFSM(clockSeconds: { now })
        fsm.setMode(.maximum)
        let gen = fsm.beginBiometricAuth()
        XCTAssertTrue(fsm.onBiometricSuccess(callbackGeneration: gen))
        fsm.onFaceCountSample(callbackGeneration: gen, faceCount: 1)
        fsm.onFaceCountSample(callbackGeneration: gen, faceCount: 1)
        XCTAssertEqual(fsm.snapshot().state, .visible)

        for _ in 1..<240 {
            now += 0.250
            fsm.onFaceCountSample(callbackGeneration: gen, faceCount: 1)
            fsm.tickWatchdog()
            XCTAssertEqual(fsm.snapshot().state, .visible)
        }

        now += 0.250
        fsm.onFaceCountSample(callbackGeneration: gen, faceCount: 1)
        fsm.tickWatchdog()
        XCTAssertEqual(fsm.snapshot().state, .locked)
        XCTAssertEqual(fsm.snapshot().lastReason, .sessionTimeout)
    }
}
