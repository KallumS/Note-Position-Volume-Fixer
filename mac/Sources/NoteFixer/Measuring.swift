import AVFoundation
import Foundation

/// The instrument was still busy after a wait: worth another try once it has had longer to load.
struct StalledRender: LocalizedError {
  let at: Double
  var errorDescription: String? {
    String(format: "The instrument stopped rendering %.1f s into the test, so nothing was measured. Try again, with more seconds to load samples.", at)
  }
}

/// The parts of a measuring run that need neither the window nor a plug-in, so SelfTest can check them.
enum Measuring {
  /// What to ask the shared Lua's `layout` for, for one articulation (nil: the instrument has none).
  static func layoutArgs(_ inst: Instrument, _ art: Articulation?, low: Int, high: Int, levels: [Int], takes: Int, skipKeys: [Int]) -> [String: Any] {
    var args: [String: Any] = ["low": low, "high": high, "levels": levels, "takes": takes, "skipKeys": skipKeys,
                               "dynamics": (art?.dynamics ?? 1) == 2 ? "cc1" : "velocity", "expression": true]
    args["legato"] = "byName" // connected notes too, for articulations (or instruments) named legato
    args["articulation"] = art.map { $0.name.isEmpty ? inst.name : $0.name } ?? inst.name
    if let art {
      args["send"] = (try? Bridge.object(art.send)) ?? []
      if let ch = art.channel { args["outChannel"] = ch }
      if let c = art.category { args["category"] = c } // a map can mark it legato, whatever its name
    }
    return args
  }

  /// Play and measure once, and once more if most of it was silent or the instrument stalled. Returns the result with the most notes heard,
  /// or nil. Throws CancellationError when stopped. `wait` returns false when stopped.
  @MainActor
  static func twoTries(_ attempt: () async throws -> [String: Any], wait: () async -> Bool, note: (String) -> Void) async throws -> [String: Any]? {
    var best: [String: Any]?
    func count(_ r: [String: Any]?, _ key: String) -> Int? { ((r?["stats"] as? [String: Any])?[key] as? NSNumber)?.intValue }
    for number in 1...2 {
      let result: [String: Any]
      do { result = try await attempt() } catch is CancellationError { throw CancellationError() } catch is StalledRender where number == 1 {
        // Still loading, most likely, as silence would be.
        note("the instrument was too busy to play. Waiting longer and trying again.")
        if !(await wait()) { throw CancellationError() }
        continue
      } catch {
        note(error.localizedDescription)
        break
      }
      let found = count(result, "found") ?? 0, notes = count(result, "notes") ?? 1
      if found > count(best, "found") ?? -1 { best = result }
      // Mostly silent the first time: perhaps still loading. Keys outside a patch's range are silent too,
      // so a second try that hears no more is taken as its range.
      if found >= notes * 8 / 10 || number == 2 { break }
      note("only \(found) of \(notes) notes were heard. Waiting longer and trying again.")
      if !(await wait()) { throw CancellationError() }
    }
    return best
  }
}
