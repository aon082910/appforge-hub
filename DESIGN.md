# AppForge Hub design rules

Read this before you change `web/src/index.css` or the pages in `web/src/pages/`. It is short on purpose. If a change needs something this file does not cover, add the rule here first, then build it.

## Reference

**Lovable** (lovable.dev, the chat-to-app builder). AppForge Hub does the same job: describe an app, talk to the builder on the left, see the result on the right. Values below come from lovable.dev (read 2026-12-20): warm off-white page `#fbfaf8`, warm panel `#f7f6f1`, near-black `#1e1e1e` buttons with `#fafafa` text, very soft layered shadows, large round corners on cards.

- Home starts with a question and one big round prompt box. Your apps follow as cards.
- The project page is chat on the left and a framed preview on the right.
- Warm grays, near-black buttons, no accent color. Color only means status.

What we change on purpose:

- The reference font (Camera Plain) is not free to bundle. We use the system font.
- We add a dark theme in the same warm grays. It follows the system setting.
- No logo, gradient artwork or wording from the reference.

## Colors

Defined in `web/src/index.css`, light first, dark under `prefers-color-scheme: dark`. Use the class names, never raw Tailwind grays.

| Name | Light | Dark | Use |
|---|---|---|---|
| `page` | `#fbfaf8` | `#191918` | Page. |
| `side` | `#f7f6f1` | `#141413` | Sidebar, or top bar on phones. |
| `panel` | `#ffffff` | `#232321` | Cards, prompt box, preview frame. |
| `raised` | `#eeece5` | `#2f2e2b` | Hover, current link, tab track. |
| `line` | `#e8e5de` | `#353430` | Card and frame lines. |
| `control` | `#8c877d` | `#7a766c` | Input lines (3:1 against the panel). |
| `ink` / `mute` | `#1b1b1b` / `#6b675f` | `#f5f4f0` / `#a8a39a` | Text / hints and labels. |
| `cta` / `cta-ink` | `#1e1e1e` / `#fafafa` | `#f5f4f0` / `#1b1b1b` | Main buttons. |
| `bubble` | `#eeece5` | `#2f2e2b` | Your own chat messages. |
| `ok`, `bad`, `warn` | `#1a7a3c`, `#b42318`, `#8a5a00` | `#6fcf8e`, `#ff8a80`, `#f0c060` | Running or saved, errors, warnings. |

## Fonts

- System sans everywhere; `font-mono` for file names, logs and build output.
- Home question `text-3xl` (phones) and `text-4xl`. Section titles `text-lg` or `text-xl`, all semibold. Body `text-sm`.

## Spacing and shape

- Prompt box `rounded-3xl`, cards and the preview frame `rounded-2xl`, inputs and square buttons `rounded-lg`, prompt-box buttons `rounded-full`.
- `shadow-prompt` is for the prompt box, the chat box, form cards and a hovered app card. Nothing else has a shadow.
- Below 768px the sidebar becomes a top bar and the preview goes under the chat. No page scrolls sideways.

## Panels

- App card: name, status, quiet Delete at the bottom right that turns red on hover.
- Chat: your messages are bubbles set in from the left. The builder's answers are plain text with no box.
- Preview, Files and Logs share one frame. The frame is white only while an app runs in it.
- A crash shows above the frame in `bad-soft` with a dark "Ask AI to fix it" button.

## Tables

- There are none. Lists of apps are cards; lists of files are mono rows with a `raised` current row.

## Forms and buttons

- Settings and sign-in inputs have a `control` line. The two fields in the prompt box and the chat field have none, so they carry an `aria-label`.
- One `cta` button per area. Others are `panel` with a `line` border.
- Tabs are a `raised` track with a `panel` thumb.
- Keyboard focus is a 2px outline in `ink`.

## Tags

- Status is text with a dot: green "● running", gray "○ Stopped".

## Words in the UI

- Sentence case. Say what happens: "Create app", "Run", "Press Run to preview the app".

## Do not

- Do not bring back violet, or add another accent color.
- Do not use `neutral-*`, `red-*` or `text-white` classes in pages; they break one of the two themes.
- Do not restyle built apps from here. They come from `server/runtime-template/` and have their own look.
- Do not load fonts or scripts from other sites.
