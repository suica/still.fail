///|
fn main {
  @controls.set_dark(Some(true))
  @ui.run("iOS link spacing", fn(root) {
    root.ground(Is(@controls.theme().p.canvas)).padding(Is((16.0, 56.0, 16.0, 16.0))) |> ignore
    let s = fn(x : String) { Json::string(x) }
    let paragraph = fn(runs : Array[Json]) { Json::array([s("p"), Json::array(runs)]) }
    let link = Json::array([s("a"), Json::array([s("PR #9707")]), Json::object({ "href": s("https://example.com/pr/9707") })])
    let tree = Json::array([
      paragraph([s("全部通过。PR #9707")]),
      paragraph([s("全部通过。"), link]),
      paragraph([s("全部通过。Station")]),
    ])
    let source = "全部通过。PR #9707\n\n全部通过。[PR #9707](https://example.com/pr/9707)\n\n全部通过。Station"
    @controls.markdown_node(root, fn() { source }, tree=fn() { Some(tree) }, size=fn() { 14.0 }) |> ignore
  }, theme=fn() { @ui.Theme::ios_dark() })
}
