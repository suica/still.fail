///|
fn main {
  @ui.run("iOS link spacing", fn(root) {
    root.padding(Is((16.0, 32.0, 16.0, 16.0))) |> ignore
    for runs in [
      [@text.span("全部通过。PR #9707")],
      [@text.span("全部通过。"), @text.link("PR #9707", "pr")],
      [@text.span("全部通过。Station")],
    ] {
      root.box(fn(row) {
        row.words_runs(Is(runs)).words_look(Is({ ..@view.words_plain, size: 16.0, line: 26.0 })) |> ignore
      }) |> ignore
    }
  }, theme=fn() { @ui.Theme::ios_dark() })
}
