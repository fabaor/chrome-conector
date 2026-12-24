🇧🇷 [Versão em Português](README.pt-BR.md)

# Chrome Conector

A local Node.js bridge + Chrome extension (Manifest V3) that lets an agent — for example Grok Bot — act in your Chrome, **only while you have the extension turned on**.

Created by **Fabio Rieger**.

The extension starts **off**. While it is off, no command is executed.

## Security warning

Read this before installing.

- This extension asks for the **debugger** permission and access to all sites. This is required to type, perform real mouse clicks, scroll, drag, use shortcuts and capture the full page. While it is on, whoever sends commands can read and control the tabs in your Chrome.
- **Whoever has the token controls Chrome**, while the extension is on. Treat the token like a password.
- **Never share the token**, and don't put it in a repository, screenshot, email or public chat. Each installation generates its own token; someone else's won't work for you, and yours shouldn't go anywhere.
- The bridge listens **only** on `127.0.0.1` (your own computer). It is not open to the internet. Even so, any program on your machine that knows the token can send commands.
- The connector starts **off**. Turn it on only when you want the agent to use Chrome; turn it off afterwards. For changes to accounts (sending, deleting, changing settings), a reasonable agreement is for the agent to ask for your OK first.
- Use is **at your own risk**. This software is provided as is, without warranty — see the [MIT license](LICENSE).

## What you need

- Google Chrome
- [Node.js](https://nodejs.org/) 18 or newer (`node -v` in Terminal)

## How to install

### 1. Download the project

Clone this repository or download the ZIP and unzip it into a permanent folder (the extension and the bridge will point to it).

If the `extensao/icons/` folder doesn't have the four PNG files yet, generate the official icons:

```bash
node scripts/extract-icons.js
```

### 2. Start the local bridge

In Terminal, inside this project's folder:

```bash
node bridge.js
```

It listens **only** on `http://127.0.0.1:8765`.

On the first run, a random token is written to `~/.chrome-conector/token` (permission `600`). The token is also shown in Terminal. Leave that window open, or use the LaunchAgent below.

### 3. (Optional, macOS) start the bridge at login

To have the bridge start on its own when you log in to your Mac:

1. In Terminal, note the path to Node and to the project folder:

   ```bash
   which node
   pwd
   ```

2. Copy the template `macos/chrome-conector.plist.example` to `~/Library/LaunchAgents/com.fabiorieger.chrome-conector.plist`.
3. Replace `CAMINHO_DO_NODE` and `CAMINHO_DO_PROJETO` with the real paths (no `~`; use the full path, for example `/Users/your-user/...`).
4. Load the service:

   ```bash
   launchctl load ~/Library/LaunchAgents/com.fabiorieger.chrome-conector.plist
   ```

To disable it: `launchctl unload ~/Library/LaunchAgents/com.fabiorieger.chrome-conector.plist`.

### 4. Install the extension in Chrome

1. Open `chrome://extensions`
2. Turn on **Developer mode** (top right corner)
3. Click **Load unpacked**
4. Choose the `extensao` folder of this project (the one containing `manifest.json`)

### 5. Paste the token and turn it on

1. Click the Chrome Conector icon in the Chrome toolbar
2. Paste the token and click **Salvar token**
3. Click **Ligar**

While it is on, the icon shows the **ON** badge.

## To turn it off

Click the extension icon and then **Desligar**. The ON badge disappears and the agent stops acting in Chrome.

To stop the bridge (if you started it in Terminal), go back to Terminal and press `Ctrl+C`. If you want, remove the extension in `chrome://extensions`.

## Command-line usage

Commands go to the bridge on your own computer (never over the internet). Example:

```bash
curl -sS -X POST http://127.0.0.1:8765/cmd \
  -H "X-Token: $(cat ~/.chrome-conector/token)" \
  -H "Content-Type: application/json" \
  -d '{"action":"list_tabs"}'
```

The bridge waits up to 60 seconds for the extension's response. If the extension is off, the command is not executed.

## Actions

All of them take the tab's `tabId`, except `list_tabs` and `open_url`. JSON examples for the `POST /cmd` body:

**Tabs and navigation**

```json
{"action":"list_tabs"}
{"action":"open_url","url":"https://example.com"}
{"action":"switch_tab","tabId":123}
{"action":"activate_tab","tabId":123}
{"action":"close_tab","tabId":123}
{"action":"navigate","tabId":123,"url":"https://example.com"}
{"action":"back","tabId":123}
{"action":"forward","tabId":123}
{"action":"reload","tabId":123}
```

`switch_tab` and `activate_tab` do the same thing: they activate the tab and focus the window. `open_url` always opens a new tab.

**Reading and filling**

```json
{"action":"read_page","tabId":123}
{"action":"get_html","tabId":123,"selector":"#titulo"}
{"action":"click","tabId":123,"selector":"#enviar"}
{"action":"fill","tabId":123,"selector":"#nome","value":"Fabio"}
{"action":"select_option","tabId":123,"selector":"#cor","value":"azul"}
{"action":"type","tabId":123,"selector":"#editor","text":"linha1\nlinha2","clear":true}
{"action":"wait","ms":500}
```

`click` uses a DOM click (sometimes not enough for Google Docs menus). `type` types with the real keyboard. Since 0.5.0, `fill` and `type` read the field afterwards and return `verified`: if the text did not stay there, the command fails with `ok:false`. In the text, `\n` becomes Enter. `get_html` returns the `outerHTML` (up to about 100 thousand characters; `selector` is optional).

**Real mouse and keyboard** (Chrome shows the debugging bar)

```json
{"action":"mouse_click","tabId":123,"selector":"#menu-btn"}
{"action":"mouse_click","tabId":123,"x":120,"y":80,"button":"right"}
{"action":"mouse_click","tabId":123,"selector":"#item","clickCount":2}
{"action":"mouse_move","tabId":123,"selector":"#hover"}
{"action":"scroll","tabId":123,"selector":"#fim"}
{"action":"scroll","tabId":123,"deltaY":800}
{"action":"drag","tabId":123,"fromX":40,"fromY":40,"toX":300,"toY":80}
{"action":"press_key","tabId":123,"key":"Enter"}
{"action":"press_key","tabId":123,"key":"Cmd+A"}
{"action":"press_key","tabId":123,"key":"Alt+/"}
{"action":"press_key","tabId":123,"key":"c","modifiers":{"cmd":true}}
```

`mouse_click` accepts `selector` (the center of the element, including simple same-origin iframes) or screen `x`,`y`. Options: `button` (`left`, `right`, `middle`), `clickCount` (2 = double click) and `modifiers`. Shortcuts like Cmd+A / Cmd+C / Cmd+V use Chrome's editing commands when needed.

**Screenshot and JavaScript**

```json
{"action":"screenshot","tabId":123}
{"action":"screenshot","tabId":123,"full":true}
{"action":"eval","tabId":123,"expression":"document.title"}
```

`screenshot` with `full:true` captures the whole page. The `eval` action runs JavaScript in the page and returns the result; it is powerful — use it only when the other actions aren't enough.

There is no action to read cookies.

**Numbered clicks**

When a button or link has no easy selector, ask for a screenshot with the clickable elements numbered, read the number and click by it.

```json
{"action":"numbered_screenshot","tabId":123}
{"action":"click_number","tabId":123,"number":7}
{"action":"click_number","tabId":123,"number":7,"doubleClick":true}
{"action":"click_number","tabId":123,"number":4,"focus":true}
```

`numbered_screenshot` finds the clickable elements visible in the part of the page on screen (buttons, links, fields, selects, interactive `[role]`, `contenteditable`, elements with `onclick` or `cursor: pointer`), including same-origin iframes and open shadow DOM. It skips what is hidden, disabled, off screen, covered by another element or duplicated. It draws numbered yellow badges (`1`, `2`, `3`…) in reading order, takes a PNG screenshot of the tab and removes the badges right away, even on error. It returns `dataUrl` (the numbered screenshot) and `elements`, a list with `number`, `tag`, `role`, `text`, `cx`, `cy` (center, in CSS pixels of the tab) and `rect`. The map is kept per tab. At most 150 numbers.

`click_number` clicks the center of item `number` from the latest numbered screenshot of that tab, with a real mouse click. `doubleClick:true` double-clicks; `focus:true` only focuses the element, without clicking. It fails with a clear error if there is no `numbered_screenshot` for the tab yet, if the number does not exist, or if the page changed or scrolled since the screenshot (take a new numbered screenshot then). Changing only the `#` part of the address does not invalidate the map.
**Batch of actions (`batch`) and waiting for an element (`wait_for`)**

`batch` runs several steps in **a single request**, in order. Each step is a normal command. A step without `tabId` uses the tab from the previous step; after `open_url`, the following steps use the new tab. `open_url`, `navigate` and `reload` wait for the page to load before the next step.

```json
{
  "action": "batch",
  "stopOnError": true,
  "steps": [
    {"action": "open_url", "url": "https://example.com"},
    {"action": "wait_for", "selector": "h1", "timeoutMs": 5000},
    {"action": "read_page"}
  ]
}
```

The response contains `data.results`, one item per executed step, with `step` (index), `action`, `ok`, `ms` (duration) and `data` or `error`. With `stopOnError: true` (the default), the batch stops at the first failing step and later steps are not listed in `results` (`data.stopped: true`). With `stopOnError: false`, it runs to the end. If any step fails, the response has `ok: false`. Limits: up to 50 steps and about 280 seconds per batch (the bridge waits up to 300 seconds for a `batch`; up to 60 for other commands).

`wait_for` waits for an element to appear on the page instead of a fixed pause. `timeoutMs` is optional (default 10,000, maximum 60,000). If the element does not appear in time, the step fails. It also works outside a batch.

```json
{"action":"wait_for","tabId":123,"selector":".resultado","timeoutMs":8000}
```

**Recipes: teach by doing (record and replay)**

You do a task once in Chrome and the connector records the steps as a named recipe. Later, just ask it to replay.

```json
{"action":"record_start","name":"meu-fluxo"}
{"action":"record_status"}
{"action":"record_stop"}
{"action":"recipe_list"}
{"action":"recipe_run","name":"meu-fluxo","vars":{"senha":"..."}}
{"action":"recipe_delete","name":"meu-fluxo"}
```

1. `record_start` starts recording on the active tab (or the given `tabId`). The name only accepts lowercase letters, digits, `-` and `_`. A pill `● Gravando: meu-fluxo [Parar]` appears in the top-right corner of the page.
2. Do the task normally: clicks, fields, selects, Enter and links that change the page. Recording continues on the new page of the same tab.
3. To finish, click **Parar** on the pill or send `record_stop`. The recipe is saved to `~/.chrome-conector/receitas/<name>.json`.

Recorded steps are `click`, `fill` (one per field, with the final value), `select`, `press` (Enter) and `navigate`. Each one stores `id`, `name`, `aria-label`, `placeholder`, selector, text and position, so the element can be found again. **A password field is never saved with its real value:** it becomes `{{senha}}` with `isPassword: true`.

`recipe_run` replays the recipe on the active tab (or the given `tabId`). Options: `navigate: true` first opens the address where recording started; `stepDelayMs` is the pause between steps (default 300); `vars` replaces `{{key}}` markers. If a variable such as `{{senha}}` is missing, nothing runs and the error says which one is missing. The response has a step-by-step report (`report`, where `by` says how the element was found) and stops at the first failing step. `recipe_list` lists saved recipes and `recipe_delete` deletes one.

## What's new in version 0.5.0

**Check after `fill` and `type`**

After filling or typing, the connector reads the field and returns `verified`.

- `verified:true`: the text is in the field.
- If the text did not land (read-only field, a mask that drops letters, a character limit), the command returns `ok:false`, `verified:false` and `actual` with what stayed in the field.
- `fill` refuses a disabled or read-only field, and a file field (for files, use `upload`).
- `type` with Tab in the text does not check (focus moves to another field) and returns `verified:null`.
- **Password field:** the check happens inside the page and returns only `verified` and `secret:true`. The value is never returned.

**Page dialogs (alert, confirm, prompt)**

A dialog freezes the tab. During `click`, `fill`, `select_option`, `upload`, `type`, `mouse_click` and `press_key`, the connector watches the tab. If the page opens a dialog, the command returns `ok:false` and `data.dialog` with the type, message and address. The connector **does not answer the dialog by itself**.

```json
{"action":"dialog","tabId":123}
{"action":"dialog","tabId":123,"accept":false}
{"action":"dialog","tabId":123,"accept":true}
{"action":"dialog","tabId":123,"accept":true,"promptText":"texto"}
```

- Without `accept`: it only reports whether a dialog is open (`open`). If the tab does not respond and the dialog opened without the connector watching, it returns `open:null` and `unresponsive:true`.
- With `accept`: it answers the dialog (OK or Cancel). Use it only when the request says so. The agent should ask for your OK before accepting a dialog that sends, deletes or confirms something.
- Chrome limit: it can only answer a dialog that the connector saw open. Details of a dialog that opened earlier also do not appear. In those cases, you close the dialog yourself.
- While a watched dialog is open, the debugging bar stays, and it goes away when the dialog closes.

**Upload a file**

```json
{"action":"upload","tabId":123,"selector":"input[type=file]","path":"~/Downloads/exame.pdf"}
{"action":"upload","tabId":123,"selector":"#anexos","paths":["~/a.pdf","~/b.png"]}
```

The bridge reads the file from the Mac disk (absolute path, or starting with `~/`), up to 10 MB per command. The extension puts the file in the field and checks the names (`names`, `sizes`). This only chooses the file. Submitting the form is a separate step. It also works inside `batch`.

There is also `upload_file`, which picks the file straight from its path, without the bridge reading its contents (good for large files):

```json
{"action":"upload_file","tabId":123,"files":["/Users/you/Downloads/exame.pdf"]}
{"action":"upload_file","tabId":123,"filePath":"/Users/you/Downloads/exame.pdf","accept":"pdf"}
```

`files` (or `filePath`) must be the absolute path of the file on the Mac. Without `selector`, it looks for the page's `input[type="file"]` fields and uses the last one; `selector` picks a specific field. With several fields, `accept` helps choose: `image` (or `photo`, `foto`) prefers the field that accepts images, and `document` (or `pdf`, `doc`) prefers the one that accepts PDF or documents. The response has `matchedInputs` (how many fields it found) and `chosenAccept`. If the site only creates the field after clicking Attach, click it first. Like `upload`, this only picks the file; submitting the form is a separate step.

**Password saved in Chrome**

```json
{"action":"password_autofill","tabId":123}
{"action":"password_autofill","tabId":123,"selector":"#senha"}
```

The extension cannot read Chrome's saved passwords, and no command reads, returns or stores a password. This action does what you would do. It clicks the password field and, if Chrome itself offers the saved password for the site, accepts the suggestion. Enter is sent only when Chrome is already showing the suggestion preview in the field. With no suggestion, nothing is sent and the command returns `ok:false` and "o Chrome não ofereceu senha salva".

The response has only `filled` (whether the field is filled), `autofilled` (marked by Chrome), `usernameFilled` and `site`. If the field was already filled, it returns `alreadyFilled:true` without changing it. Only on http/https pages. It does not submit the form.

## Tip: Google Docs

Google Docs doesn't behave like a regular page.

- To type in the body of the document, use the selector `.docs-texteventtarget-iframe` in the `type` action.
- The title field is not the body: pressing Enter in the title doesn't return focus to the text.
- The `click` action (DOM click) often fails in the menus. Prefer `mouse_move` followed by `mouse_click` — for example on the File menu (`#docs-file-menu`). Hover over the item before clicking.
- The `eval` action may be blocked by Docs' Trusted Types.
- A blank document that has never been edited may not exist in Drive yet; in that case, "Move to trash" is disabled.

While mouse, keyboard or full-page screenshot actions run, Chrome shows the "is debugging this browser" bar. This is expected and goes away when the action finishes.

## Permissions (why each one exists)

The extension asks for the minimum it needs to work, but its reach is broad on purpose: it needs to read and click in any open tab.

- **tabs** — list tabs, open an address and take a screenshot of the visible tab
- **scripting** — read the page text, click and fill fields
- **storage** — remember whether it is on/off and keep the token only on this computer
- **activeTab** — helper permission when acting on the tab
- **alarms** — wake the extension up every ~30 seconds, in case Chrome puts it to sleep while it is on
- **debugger** — required to type, perform real mouse clicks, scroll, drag, use keyboard shortcuts, capture the full page and, since 0.5.0, to notice dialogs during `click`, `fill`, `select_option` and `upload`
- **windows** — focus the window of the tab the agent is going to act on
- **Access to all sites (`<all_urls>`)** — required to act on any open page and to talk to the bridge on `127.0.0.1`. Without it, the connector would only work on one fixed site

## Compact text map (no image)

```json
{"action":"compact_map","tabId":123}
{"action":"compact_map","tabId":123,"format":"text"}
{"action":"mapa_compacto","tabId":123,"format":"json","summaryChars":0}
```

Returns the page as short text: URL, title, number of elements, headings (h1 to h3), a summary of the visible text (up to 300 characters; `summaryChars` changes the limit, 0 turns it off) and one line per clickable or fillable element on screen. It takes no screenshot and draws nothing on the page.

```
URL: https://example.com/
Título: Example Domain
Elementos: 1
Títulos: Example Domain
Texto: Example Domain / This domain is for use in illustrative examples...
[1] link "Learn more" (/)
```

- **The numbers are the same as `numbered_screenshot`.** `compact_map` uses the same search and the same order as the numbered screenshot and stores the same map for the tab. So any `[N]` in the list can go straight to `click_number` (`{"action":"click_number","tabId":123,"number":N}`) without taking a screenshot first. To fill a field, use `click_number` with `"focus":true` on the field's number and then `type`.
- The same rules as the numbered screenshot apply: only elements visible on screen, at most 150. The header says how many clickable elements are off screen; scroll and run it again. If the page changes or scrolls after the map, `click_number` asks for a new map.
- A password field never shows its value: it appears as `valor="[oculto]"`.
- `format`: `both` (default: `text` + `elements` list in JSON), `text` (only the string ready for a prompt) or `json` (only structured data). `mapa_compacto` is an alias of `compact_map`.
- Without `tabId`, it uses the active tab of the last focused window. It works inside `batch`.

## Dynamic Island and panic button of mac-conector

The bridge integrates on its own with the Dynamic Island of `mac-conector`, with no configuration. If the Island is not installed, nothing changes.

**Single panic switch.** Before sending any command to the extension, the bridge checks whether `~/.mac-conector/panic` exists (created by the Island's Stop button, the ⌘⇧. shortcut or `mac-ilha panic`). If it exists, the command does not go to Chrome and the response is HTTP 423:

```json
{"id":null,"ok":false,"panic":true,"error":"Pausado pelo botão de pânico no Mac. Use retomar na Ilha ou ⌘⇧. para continuar."}
```

If panic turns on while the command is still waiting for the extension to pick it up, it is also cancelled before delivery. A command that already reached the extension, including a running `batch` or recipe, finishes the steps it already started; later commands are blocked. After `mac-ilha resume` (or Resume / ⌘⇧.), everything works normally again.

**Island and daily log.** Each command notifies the Island through the socket `~/.mac-conector/ilha.sock`: at the start it sends `show` with `status: "running"` (the Island appears with the robot name and the action), and at the end it sends `log` with `ok` or `error`. A command blocked by panic becomes `show` with `status: "blocked"`. Each notification waits at most 50 ms; if the Island does not answer, the bridge itself writes the line to the daily log `~/.mac-conector/logs/YYYY-MM-DD.jsonl`, in the same format (`timestamp`, `bot`, `action`, `status`). An Island failure never breaks the command or delays it beyond that.

**Robot name.** It comes from the `"bot"` field of the command JSON (e.g. `{"action":"list_tabs","bot":"Programador"}`); if missing, from `MAC_CONECTOR_BOT`; if neither exists, it shows `Chrome`.

**Privacy.** The log stores only short descriptions, such as `Chrome · Lendo mapa compacto`, `Chrome · Clicando em [3]`, `Chrome · Abrindo aba`, `Chrome · Executando lote (4 ações)`. Typed text, field values, URLs, selectors and code never go to the log.

## Shadow DOM and iframes in the numbers

`numbered_screenshot`, `compact_map` and `click_number` also see:

- **Open Shadow DOM, including nested** (shadow inside shadow). Closed Shadow DOM (`mode: "closed"`) cannot be read by extensions and is left out.
- **Same-origin iframes**, including nested ones and iframes inside shadow. The position is added to the parent iframe's position and respects the iframe clipping, so the badge and the click land in the right place.
- An element placed in a `<slot>` stays in the page DOM and appears only once.

In the `compact_map` text, elements inside shadow get `[shadow]` at the end of the line, and iframe elements get `[iframe]`. The numbers stay the same between `compact_map` and `numbered_screenshot`.

**Cross-origin iframes** are not read: their content is not listed. The `compact_map` header reports how many are on screen (`iframes cross-origin: N (conteúdo não listado)`), and the JSON has `crossOriginIframes`. To act inside them, use `mouse_click` with `x`,`y`.

`click_number` with `"focus": true` focuses the marked element itself, even inside shadow or an iframe. Then `type` checks the field that is actually focused, also inside shadow or an iframe. A password field is still always `valor="[oculto]"`, inside or outside shadow and iframes.

## License

[MIT](LICENSE) — Copyright (c) 2026 Fabio Rieger.
