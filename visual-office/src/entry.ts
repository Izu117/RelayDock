import { routeFor } from "./route";

if (routeFor(location.search).page === "runner") {
  void import("./runner-page");
} else {
  // `/`, `?scene=board`, the retired 2d/v1/v2/studio aliases and any unknown scene: the work board.
  void import("./office-board");
}
