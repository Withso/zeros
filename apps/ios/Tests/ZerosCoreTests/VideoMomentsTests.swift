import Testing
@testable import ZerosCore

/// The expected values come from running the Mac's own video-key-frames.ts.
struct VideoMomentsTests {
    @Test func theWholeVideoIsLookedThroughAboutEveryHalfSecond() {
        #expect(VideoMoments.sampleTimes(length: 100) == [0, 50])
        #expect(VideoMoments.sampleTimes(length: 1_000) == [0, 475, 950])
        #expect(VideoMoments.sampleTimes(length: 4_871.667)
                == [0, 482, 964, 1446, 1928, 2411, 2893, 3375, 3857, 4339, 4821])
        #expect(VideoMoments.sampleTimes(length: 12_000).count == 25)
        for length in [0, -1, .nan, .infinity] { #expect(VideoMoments.sampleTimes(length: length).isEmpty) }
    }

    @Test func aLongVideoTakesNoLonger() {
        let times = VideoMoments.sampleTimes(length: 600_000)
        #expect(times.count == 40)
        #expect(times.prefix(4) == [0, 15_383, 30_767, 46_150] && times.last == 599_950)
    }

    @Test func brightnessIsWhatTheEyeSees() {
        let points: [UInt8] = [255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 0, 12, 200, 77, 1]
        #expect(VideoMoments.brightness(rgba: points) == [76, 150, 29, 255, 130])
        #expect(VideoMoments.brightness(rgba: []) == [])
    }

    private func moments(_ length: Double, _ samples: [VideoMoments.Sample] = []) -> [Int] {
        VideoMoments.pick(length: length, samples: samples).map(\.time)
    }

    /// A sample every half second, each one even brightness.
    private func film(to last: Int, _ brightness: (Int) -> UInt8) -> [VideoMoments.Sample] {
        stride(from: 0, through: last, by: 500).map {
            VideoMoments.Sample(time: $0, brightness: [UInt8](repeating: brightness($0), count: 16))
        }
    }

    @Test func theFirstAndTheLastPictureAlwaysCount() {
        #expect(moments(5_000, film(to: 4_950) { _ in 40 }) == [0, 4_950])
        #expect(VideoMoments.pick(length: 4_871.667, samples: []) == [
            VideoMoments.Moment(time: 0, reason: .first), VideoMoments.Moment(time: 4_821, reason: .last),
        ])
        // Too short for two, or its length can't be read.
        for length in [300, 0, .nan] { #expect(moments(length) == [0]) }
    }

    @Test func aChangeCountsOnceItStandsStill() {
        #expect(VideoMoments.changes(film(to: 5_000) { $0 < 2_200 ? 0 : 255 })
                == [VideoMoments.Change(time: 2_500, amount: 1, sample: 5)])
        // A screen slides in: half way at 2 s, there at 2.5 s.
        #expect(VideoMoments.changes(film(to: 5_000) { $0 < 2_000 ? 0 : $0 == 2_000 ? 100 : 200 })
                == [VideoMoments.Change(time: 2_500, amount: 200 / 255, sample: 5)])
        // What never stands still counts again after a while.
        let moving = film(to: 5_000) { $0 < 2_000 ? 0 : UInt8(30 + ($0 - 2_000) * 30 / 500) }
        #expect(VideoMoments.changes(moving).map(\.time) == [2_500, 3_500, 4_500, 5_000])
    }

    @Test func aPictureThatIsAlreadyThereIsNotTakenAgain() {
        // Another screen from 3 s to 6 s, then the first one again.
        #expect(moments(9_050, film(to: 9_000) { (3_000..<6_000).contains($0) ? 200 : 0 }) == [0, 3_000, 9_000])
        // A flash changes nothing.
        #expect(moments(5_050, film(to: 5_000) { $0 == 2_000 ? 255 : 0 }) == [0, 5_000])
    }

    /// Made-up scenes, the same on both sides.
    @Test(arguments: [
        (7.0, 30_000.0, [0, 768, 3_072, 12_287, 20_735, 21_503, 23_038, 29_950]),
        (11, 61_234.5, [0, 4_706, 23_532, 29_808, 32_945, 34_514, 37_652, 61_184]),
        (3, 9_050, [0, 500, 2_500, 4_000, 4_500, 6_500, 7_500, 9_000]),
        (5, 2_400, [0, 470, 2_350]),
    ])
    func theMacTakesTheSameOnes(seed: Double, length: Double, expected: [Int]) {
        var number = seed
        func next() -> Double {
            number = (number * 1_103_515_245 + 12_345).truncatingRemainder(dividingBy: 2_147_483_648)
            return number / 2_147_483_648
        }
        var picture: [UInt8] = [0, 0, 0, 0]
        let samples = VideoMoments.sampleTimes(length: length).map { time in
            if next() < 0.35 { picture = picture.map { _ in UInt8(next() * 256) } }
            return VideoMoments.Sample(time: time, brightness: picture)
        }
        #expect(moments(length, samples) == expected)
    }

    @Test(arguments: [
        ("Recording of iPhone 17 at 07.46.12.mp4", "Recording-of-iPhone-17-at-07-46-12"), ("a.b.c.mov", "a-b-c"),
        ("a - b_c.mov", "a---b_c"), ("-x-.mov", "x"), ("noending", "noending"), (".mov", "video"), ("???", "video"),
        ("Résumé ñ.mov", "R-sum"), ("Re\u{301}sume\u{301}.mov", "Re-sume"), ("日本語.mov", "video"),
        (String(repeating: "a", count: 100) + ".mov", String(repeating: "a", count: 60)),
        (String(repeating: "x", count: 59) + " yz.mov", String(repeating: "x", count: 59)),
    ])
    func theFilesAreCalledAfterTheVideo(video: String, stem: String) {
        #expect(VideoMoments.pictureName(video, index: 7) == stem + "-frame-8.jpg")
        #expect(VideoMoments.timelineName(video) == stem + "-timeline.txt")
    }

    @Test func aTextSaysWhenEachWasTaken() {
        let pictures = [(0, VideoMoments.Reason.first), (4_250, .change), (3_723_449, .last)].enumerated().map {
            (name: VideoMoments.pictureName("Loader.mov", index: $0),
             moment: VideoMoments.Moment(time: $1.0, reason: $1.1))
        }
        #expect(VideoMoments.timeline("Loader.mov", length: 3_723_499.9, pictures: pictures) == """
            Video: Loader.mov
            Length: 1:02:03.5

            Key frames:
            00:00.0 Loader-frame-1.jpg: first frame
            00:04.3 Loader-frame-2.jpg: the picture changed
            1:02:03.4 Loader-frame-3.jpg: last frame

            """)
        #expect(VideoMoments.groupName("Loader.mov") == "Loader.mov frames")
    }
}
