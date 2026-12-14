import { OpenTui, OpenTuiHost, OpenTuiSubscription } from "@effect/ui-opentui";
import { Effect, Schema } from "effect";
import { UiSchema } from "effect/ui";

const Message = UiSchema.TaggedEnum({
  Frame: { index: Schema.Number },
  Skip: {},
});
const Welcome = OpenTui.component({
  message: Message,
  model: Schema.Struct({ frame: Schema.Number, skipped: Schema.Boolean }),
  name: "FullSelfDrive",
}).make({
  init: () => ({ frame: 0, skipped: false }),
  subscriptions: () => [
    OpenTuiSubscription.shortcuts(
      ["space", "escape", "return"].map((key) => ({
        key,
        message: Message.Skip(),
      }))
    ),
  ],
  update: {
    Frame: ($, { index }) => $.evolve({ frame: index }),
    Skip: ($) => $.evolve({ skipped: true }),
  },
  view: (h, model) => {
    const lane = "─".repeat(model.frame);
    return h.box
      .style({ flexDirection: "column", padding: 1 })
      .children(
        h.text(h.b("Welcome to Full Self-Drive")),
        h.text(`Simple Changes     ${lane}${model.frame === 10 ? "╮" : ""}`),
        h.text(
          model.frame === 10 ? "                             ├─ [ FSD ]" : " "
        ),
        h.text(`Simple Changelogs  ${lane}${model.frame === 10 ? "╯" : ""}`),
        h.text("Space to skip • no settings changed")
      );
  },
});
export const animate = (): Promise<void> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* OpenTuiHost.mountEffect(
          Welcome,
          {},
          { renderer: { exitOnCtrlC: true, useMouse: false } }
        );
        for (let index = 1; index <= 10; index += 1) {
          if (root.model()?.skipped) {
            return;
          }
          root.send(Message.Frame({ index }));
          yield* Effect.sleep(index === 10 ? 180 : 55);
        }
      })
    )
  );
