#if DEBUG
import Foundation
import ZerosCore

/// What an agent shows with Zeros' own tools: charts with numbers beside them, and a page.
nonisolated extension SessionSample {
    static func shown(_ name: String) -> SessionSample? {
        switch name {
        case "chart-154":
            SessionSample(messages: [
                .user("how long does the app take to start, build by build?", ago: 60),
                .tool("Bash", kind: "execute", input: ["command": "scripts/start-times", "description": "Read the start times"],
                      output: "6 builds", ago: 40),
                .agent("It starts in 0.8 seconds now, less than half of what build 998 took.", ago: 20), chart(line, ago: 15),
                .agent("The step at build 1003 is the chat that is read later. Nothing else changed the time by more than a tenth.", ago: 10),
            ], title: "Start time")
        case "dashboard-154":
            SessionSample(messages: [
                .user("show me this month's releases", ago: 60),
                .agent("We released more often than last month, and each one took less time.", ago: 20), chart(dashboard, ago: 15),
            ], title: "Releases")
        case "shares-154":
            SessionSample(messages: [
                .user("where does the build time go?", ago: 60),
                .agent("Most of it goes to the tests. The number of files says little about how long they take.", ago: 20), chart(shares, ago: 15),
            ], title: "Build time")
        case "page-154":
            SessionSample(messages: [
                .user("draw the Run stream so that I can change its speed", ago: 60),
                .agent("Here it is. Move the slider to change how fast the pieces go on.", ago: 20), page(stream, ago: 15),
            ], title: "Run stream")
        default: nil
        }
    }

    private static func chart(_ document: String, ago: Double) -> Message {
        .tool("mcp__zeros_workspace__visualize_present", kind: "mcp", input: ["title": "Chart"], output: .string("zeros-visualization-v1\n" + document), ago: ago)
    }

    private static func page(_ html: String, ago: Double) -> Message {
        let document: CloudJSONValue = ["version": 1, "title": "Run stream, with its speed", "html": .string(html)]
        let text = (try? JSONEncoder().encode(document)).map { String(decoding: $0, as: UTF8.self) } ?? ""
        return .tool("mcp__zeros_workspace__artifact_present", kind: "mcp", input: ["title": "Page"], output: .string("zeros-html-artifact-v1\n" + text),
                     ago: ago)
    }

    private static let line = """
        {"version":1,"title":"Start time","columns":["Build","Seconds"],
        "rows":[[998,1.9],[1001,1.82],[1002,1.85],[1003,1.1],[1005,1.04],[1007,0.8]],
        "blocks":[{"kind":"chart","chart":"line","title":"Seconds by Build","x":"Build","y":["Seconds"],"unit":"s"}]}
        """

    private static let dashboard = """
        {"version":1,"title":"Releases in December","source":"From the last 31 days",
        "columns":["Week","iPhone","Android","Mac"],
        "rows":[["1 Dec",3,2,5],["8 Dec",4,4,6],["15 Dec",6,5,5],["22 Dec",7,3,4]],
        "blocks":[
        {"kind":"metrics","items":[
        {"column":"iPhone","aggregate":"sum","label":"iPhone"},{"column":"Android","aggregate":"sum","label":"Android"},
        {"label":"Minutes for each","value":18,"detail":"24 in November"}]},
        {"kind":"chart","chart":"bar","title":"Releases by week","x":"Week","y":["iPhone","Android","Mac"]},
        {"kind":"table","title":"All of them"}]}
        """

    private static let shares = """
        {"version":1,"title":"One build","columns":["Part","Minutes","Files"],
        "rows":[["Tests",11.5,310],["Compile",6.2,280],["Pictures",3.1,46],["Upload",2.2,4]],
        "blocks":[
        {"kind":"chart","chart":"donut","title":"Minutes by part","x":"Part","y":["Minutes"],"unit":"min"},
        {"kind":"chart","chart":"scatter","title":"Files and minutes","x":"Files","y":["Minutes"],"unit":"min"}]}
        """

    private static let stream = """
        <style>
        body { margin: 0; background: #161616; color: #f2f2f2; font: 17px -apple-system; display: grid; place-content: center; height: 100vh; gap: 28px }
        #box { display: grid; grid-template-columns: repeat(4, 34px); gap: 6px; justify-content: center }
        i { width: 34px; height: 34px; border-radius: 9px; background: #f2f2f2; opacity: .16; transition: opacity .3s }
        label { display: grid; gap: 10px; text-align: center; color: #a0a0a0 }
        input { width: 260px; accent-color: #f2f2f2 }
        </style>
        <div id=box></div><label><span id=words></span><input type=range min=60 max=400 value=140></label>
        <script>
        const box = document.getElementById("box"), range = document.querySelector("input"), words = document.getElementById("words");
        for (let i = 0; i < 16; i++) box.append(document.createElement("i"));
        let step = 0;
        const say = () => words.textContent = range.value + " ms for each piece";
        const go = () => {
          [...box.children].forEach((one, i) => one.style.opacity = [1, .7, .4][(step - i + 16) % 16] || .16);
          step = (step + 1) % 16;
          setTimeout(go, range.value);
        };
        range.oninput = say; say(); go();
        </script>
        """
}
#endif
