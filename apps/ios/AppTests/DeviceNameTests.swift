import Testing
@testable import Zeros

/// Support names the iPhone the way people know it, as on the Support board.
@MainActor
struct DeviceNameTests {
    @Test func aKnownModelReadsAsItsName() {
        #expect(AppDetails.deviceName(nil, model: "iPhone18,3") == "iPhone 17")
        #expect(AppDetails.deviceName(nil, model: "iPhone17,1") == "iPhone 16 Pro")
    }

    @Test func theSimulatorNamesItself() {
        #expect(AppDetails.deviceName("iPhone 17 Pro", model: "iPhone18,1") == "iPhone 17 Pro")
    }

    @Test func aModelNewerThanTheListKeepsItsIdentifier() {
        #expect(AppDetails.deviceName(nil, model: "iPhone99,9") == "iPhone99,9")
        #expect(AppDetails.deviceName("", model: "iPhone99,9") == "iPhone99,9")
    }
}
