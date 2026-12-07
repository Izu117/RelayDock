import "./office-2d.css";
import "./runner-page.css";
import { setupRunner } from "./runner-ui";

document.title = "RelayDock · Background Runner";
document.body.className = "office-2d";
const page = document.querySelector<HTMLTemplateElement>("#runner-page")!;
document.body.replaceChildren(page.content.cloneNode(true));

const runner = setupRunner();
if (new URLSearchParams(location.search).has("phase4a-smoke")) {
  void runner.prepareSmoke();
} else {
  runner.prepareFixture();
}
