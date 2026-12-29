import AVFoundation
import AudioToolbox
import Foundation

/// What GitHub Actions checks on its Mac, with no third-party plug-ins: Apple's own DLS synth, loaded,
/// its state kept and restored, a test rendered offline and measured through the shared Lua.
///   NoteFixer --self-test <tests/fixtures>     (NPVF_LUA=<staged Lua> outside the app bundle)
@MainActor
enum SelfTest {
  static func run(fixtures: String?) async -> Int32 {
    var failures = 0
    func check(_ ok: Bool, _ what: String) {
      print((ok ? "  ok   " : "  FAIL ") + what)
      if !ok { failures += 1 }
    }
    func number(_ any: Any?) -> Double { (any as? NSNumber)?.doubleValue ?? .nan }

    guard let lua = Places.lua, let bridge = try? Bridge(directory: lua) else {
      print("  FAIL can't start the measuring code (Resources/lua, or NPVF_LUA)")
      return 1
    }
    print("Maps")
    if let fixtures {
      for (file, count) in [("Test Strings.expressionmap", 3), ("Test Strings.plist", 3), ("Test Strings.reabank", 4)] {
        let text = (try? String(contentsOfFile: fixtures + "/" + file, encoding: .utf8)) ?? ""
        let banks = (try? bridge.call("parseMap", ["text": text, "filename": file]))?["banks"] as? [[String: Any]]
        let arts = (banks?.first?["articulations"] as? [Any])?.count ?? -1
        check(arts == count, "reads \(file): \(arts) articulations")
      }
    }

    print("The run")
    do {
      var art = Articulation(name: "Smooth")
      let inst = Instrument(name: "Strings", plugin: "", component: ComponentID(AudioComponentDescription()))
      func pairs(_ a: Articulation) throws -> Int {
        let args = Measuring.layoutArgs(inst, a, low: 48, high: 72, levels: [90], takes: 1, skipKeys: [])
        return (try bridge.call("layout", args)["pairs"] as? [Any])?.count ?? 0
      }
      let unnamed = try pairs(art)
      art.category = "legato"
      let marked = try pairs(art)
      check(unnamed == 0 && marked > 10, "legato is measured where the map calls it that: \(unnamed) pairs, then \(marked)")

      let heard: [String: Any] = ["stats": ["found": 20, "notes": 20]], faint: [String: Any] = ["stats": ["found": 3, "notes": 20]]
      func tries(_ outcomes: [Result<[String: Any], Error>], stopAtWait: Bool = false) async -> (found: Int?, played: Int, waits: Int, said: Int, stopped: Bool) {
        var played = 0, waits = 0, said = 0
        do {
          let best = try await Measuring.twoTries({ played += 1; return try outcomes[played - 1].get() },
                                                  wait: { waits += 1; return !stopAtWait }, note: { _ in said += 1 })
          return (((best?["stats"] as? [String: Any])?["found"] as? Int), played, waits, said, false)
        } catch { return (nil, played, waits, said, true) }
      }
      let stalled = Result<[String: Any], Error>.failure(StalledRender(at: 1)), broken = Result<[String: Any], Error>.failure(BridgeError(message: "no MIDI"))
      check(await tries([.success(heard)]) == (20, 1, 0, 0, false), "heard at once: played once")
      check(await tries([.success(faint), .success(heard)]) == (20, 2, 1, 1, false), "mostly silent: waits and plays it again")
      check(await tries([stalled, .success(heard)]) == (20, 2, 1, 1, false), "stalled: waits and plays it again")
      check(await tries([stalled, stalled]) == (nil, 2, 1, 2, false), "stalled twice: says so, and goes on to the next")
      check(await tries([.success(faint), stalled]) == (3, 2, 1, 2, false), "what was heard before a stall is kept")
      check(await tries([broken]) == (nil, 1, 0, 1, false), "another error isn't tried again")
      check(await tries([stalled], stopAtWait: true) == (nil, 1, 1, 1, true), "Stop works while it waits")
    } catch {
      check(false, "the run: \(error.localizedDescription)")
    }

    print("Apple's DLS synth")
    let dls = ComponentID(AudioComponentDescription(componentType: kAudioUnitType_MusicDevice, componentSubType: kAudioUnitSubType_DLSSynth,
                                                    componentManufacturer: kAudioUnitManufacturer_Apple, componentFlags: 0, componentFlagsMask: 0))
    let listed = AUHost.instruments()
    check(listed.contains { ComponentID($0.audioComponentDescription) == dls }, "listed among \(listed.count) instruments")
    do {
      let unit = try await AUHost.load(dls)
      let state = AUHost.state(of: unit)
      check(state != nil, "its state is kept (\(state?.count ?? 0) bytes)")
      let fresh = try await AUHost.load(dls)
      if let state { try AUHost.restore(state, to: fresh) }
      check(true, "and restored into a fresh copy")

      // C3-B3 at two velocities, C#3 being a keyswitch, after a keyswitch at C-1
      let layout = try bridge.call("layout", ["low": 60, "high": 71, "levels": [60, 110], "takes": 1, "skipKeys": [61],
                                              "send": [["kind": "note", "pitch": 12, "vel": 127]]])
      let events = AUHost.events(fromLayout: layout)
      let seconds = number(layout["length"])
      let started = Date()
      let mono = try AUHost.renderOffline(unit, events: events, seconds: seconds)
      let took = Date().timeIntervalSince(started)
      check(abs(Double(mono.count) - seconds * 48000) < 2, "renders the whole test: \(mono.count) samples")
      check(took < seconds, String(format: "faster than real time: %.1f s of audio in %.1f s", seconds, took))
      let peak = mono.map(abs).max() ?? 0
      check(peak > 0.01, "makes sound (peak \(peak))")

      let request: [String: Any] = ["layout": layout, "measure": [String: Any](),
                                    "meta": ["instrument": "DLS", "library": "Apple", "articulation": "Piano", "measuredBy": "self-test"]]
      let result = try bridge.measure(mono: mono, sampleRate: 48000, request: request) { _, _ in false }
      let stats = result["stats"] as? [String: Any] ?? [:]
      check(number(stats["found"]) == 22 && number(stats["notes"]) == 22, "every test note found: \(stats["found"] ?? "?") of \(stats["notes"] ?? "?") (C#3 skipped)")
      let profile = result["profile"] as? [String: Any] ?? [:]
      let summary = profile["summary"] as? [String: Any] ?? [:]
      let median = number(summary["medianMs"]), lo = number(summary["minMs"]), hi = number(summary["maxMs"])
      print(String(format: "       heard %.1f to %.1f ms late, median %.1f", lo, hi, median))
      check(median > -2 && median < 60 && hi - lo < 25, "a synth with no sample start: soon after the note, and much the same on every key")
      check(result["file"] as? String == "Apple - DLS - Piano.json", "named \(result["file"] ?? "?")")

      let again = try AUHost.renderOffline(fresh, events: events, seconds: seconds)
      let result2 = try bridge.measure(mono: again, sampleRate: 48000, request: request) { _, _ in false }
      let median2 = number(((result2["profile"] as? [String: Any])?["summary"] as? [String: Any])?["medianMs"])
      check(abs(median - median2) < 0.5, String(format: "the restored copy gives the same: %.2f and %.2f ms", median, median2))

      // events on exact samples: the same test a tenth of a millisecond later is heard a tenth later
      let shifted = events.map { TestEvent(t: $0.t + 0.0001, bytes: $0.bytes) }
      let late = try AUHost.renderOffline(fresh, events: shifted, seconds: seconds)
      let r3 = try bridge.measure(mono: late, sampleRate: 48000, request: request) { _, _ in false }
      let median3 = number(((r3["profile"] as? [String: Any])?["summary"] as? [String: Any])?["medianMs"])
      check(abs((median3 - median2) - 0.1) < 0.06, String(format: "each event lands on its sample: %.3f ms later", median3 - median2))

      // CC11: a General MIDI synth answers it, and its curve is learnt
      let exLayout = try bridge.call("layout", ["low": 60, "high": 71, "levels": [90], "takes": 1, "expression": true])
      let exMono = try AUHost.renderOffline(fresh, events: AUHost.events(fromLayout: exLayout), seconds: number(exLayout["length"]))
      let exResult = try bridge.measure(mono: exMono, sampleRate: 48000, request: ["layout": exLayout, "measure": [String: Any](), "meta": ["instrument": "DLS"]]) { _, _ in false }
      let points = ((exResult["profile"] as? [String: Any])?["expression"] as? [String: Any])?["points"] as? [[String: Any]] ?? []
      let curve = points.map { number($0["db"]) }
      check(curve.count >= 4 && (curve.first ?? 0) < -10 && curve == curve.sorted(), "its response to CC11: " + points.map { String(format: "%.0f: %.1f dB", number($0["value"]), number($0["db"])) }.joined(separator: ", "))

      var calls = 0
      do {
        _ = try bridge.measure(mono: mono, sampleRate: 48000, request: request) { _, _ in calls += 1; return calls >= 3 }
        check(false, "Stop stops measuring")
      } catch {
        check(error.localizedDescription == "stopped" && calls == 3, "Stop stops measuring (\(error.localizedDescription))")
      }

      let index = try bridge.call("index", ["files": [["file": "Apple - DLS - Piano.json", "profile": profile]]])
      check((index["profiles"] as? [Any])?.count == 1, "Library.json from it")
    } catch {
      check(false, "the DLS synth: \(error.localizedDescription)")
    }
    print(failures == 0 ? "all passed" : "\(failures) failed")
    return failures == 0 ? 0 : 1
  }
}
