# locode

A desktop code editor made for AI models that run on your own computer, through [llama.cpp](https://github.com/ggml-org/llama.cpp) or [Ollama](https://ollama.com). Your code and conversations go to your local model server. Nothing is sent to an online AI service unless you add one yourself.

> Early version. It is developed and tested on an Apple Silicon Mac. The Windows build has not been tested yet, and Ollama support has only been tested against a simulated server.

## What it does

- **Autocomplete** from a small dedicated model, separate from the chat model.
- **Chat that can work on your project.** The model can read, search and edit files, run commands and use the built-in browser. It asks before it changes files or runs commands. Choose **Allow all commands in this project** in the question to stop it asking about commands, or turn on **Unattended** for everything.
- **Undo** reverts the file edits from the last request.
- **Attach files** by dragging them into the chat, pasting an image, or typing `@` and a file name. Images need a model with vision.
- **Saved conversations.** Every chat is kept in the project's `.locode` folder and can be reopened from **History**. Git ignores that folder. You can also copy chats to a backup folder, such as one Google Drive for desktop keeps in sync, and restore them from there.
- **Compact.** `/compact` replaces a long conversation with a summary and your own messages, and happens automatically when the context is nearly full.
- **Checkpoints and Git.** locode saves a copy of the project before each request and command, so you can go back even after a command deleted something. See changes, commit, switch branches, pull and push without leaving the app.
- **Plan first.** Tick **Plan** and the model shows its steps, which you can edit, before it changes anything.
- **Automatic checks.** After the model changes files, locode runs your project's check and sends any errors back to it.
- **For security work.** List the systems you may test, limit what commands can do (macOS), switch everything online off with one button, and export a report of what was done.
- **Works on its own.** With **Unattended** on, the model plans, edits, runs commands and uses the browser until the task is done, without asking. Systems outside the scope you set for the project are refused. See [Run a task without the window](#run-a-task-without-the-window).
- **Google Chrome for the model**, through the MCP server of [SeleniumBase](https://github.com/seleniumbase/SeleniumBase). It is on by default. The first time, locode downloads SeleniumBase and its own Python (about 180 MB on disk). It uses a fresh Chrome profile, so your own sign-ins are not in it. Switch it off in Settings under MCP servers.
- **Checks for humans (CAPTCHAs)** on sites you own or may automate. The model can click the box of Cloudflare Turnstile, reCAPTCHA, hCaptcha and FriendlyCaptcha with SeleniumBase. locode then looks whether it was passed, tries up to three times, and tells you itself when it was not, because small models sometimes claim that it was. Picture puzzles are left for you to solve in the Chrome window. For DataDome, SeleniumBase moves your real mouse. That is untested here.
- **Several terminals** with names you choose. Double-click a name to change it.
- **Built-in browser** with several tabs, which you can also rename. Open it with the Browser button at the bottom. You and the model share the tabs: it can switch between them, open pages, read, click, type, choose options, go back and, with a vision model, look at a screenshot. It does this without asking. You can change that in Settings.
- **Proof of results.** locode records what the model really did: changed files, commands and their results, and websites. If the answer claims something else, such as a file that does not exist or tests that never ran, the model has to check again. What stays unproven is marked in red. This finds clear cases in English answers. It does not prove that everything else is right.
- **Code help** for Python, JavaScript and TypeScript: go to a definition (F12), find all uses (Shift+F12), and a list of errors at the bottom of the window. The model has the same tools. Go, Rust and C or C++ work too if `gopls`, `rust-analyzer` or `clangd` is installed.
- **Project memory.** The model notes short facts about your project and reads them in later conversations. You can read, change and delete them in Settings.
- **Parallel tasks.** Up to three tasks work at the same time, each in its own copy of your project. You look at the changes and keep or discard them. On Windows the copy has no installed packages, so the model may have to install them first.
- **Voice input.** Press the microphone and speak. The speech model runs on your computer. It is downloaded once (about 0.9 or 2.1 GB).
- **Web tasks.** Save the steps the model took in Chrome, and repeat them without a model. A saved task always takes the same steps, so it does not choose again, for example when another product becomes the cheapest. If a page changes and a step fails, choose Repair and the model corrects the script.
- **Schedules.** Let the model or a saved web task run at set times. The Tasks page shows what each run did.
- **Saved sign-ins for Chrome**, separate for each project and off by default. You sign in yourself in an ordinary Chrome window.
- **Picture viewer.** Click a picture in the file list to see it.
- **Quick edit.** Select lines, press Cmd+K (Ctrl+K on Windows), say what to change, then keep or undo the result.
- **Search and replace** in the whole project, with a checkpoint before anything is replaced.
- **PDF, Word, Excel and PowerPoint files** can be dropped into the chat. The model reads their text, not their pictures.
- **Long tasks.** Write the next message while the model works, and get a notification when it finishes or needs you.
- **Cost counter** for online models, using the prices you enter.
- **Model profiles and comparison.** Give each model its own instructions, temperature, context size and thinking. Send one prompt to up to four models, see the answers and speeds side by side, and keep score of which was best.
- **Your own test set.** Save tasks from your work with the answers you expect, and run them all on each model.
- **A model for each job.** One model can plan, another can do quick edits or compact long conversations.
- **Model downloads.** Search Hugging Face for GGUF models in Settings, see which fit in memory, and download them with a check for damage.
- **Other model services.** Connect any service with an OpenAI-compatible API, such as DeepSeek, GLM or OpenRouter, or a server on your network. The status bar shows when a conversation goes to an online service.
- **Your own instructions.** Keep several sets of instructions for the model and switch between them with `/prompt`. They are sent with every request.
- **MCP servers and plugins.** Add MCP servers by command or web address, and use the commands, skills and MCP servers of Claude Code plugins. Plugin hooks and agents are not supported, and neither are MCP servers that need a browser sign-in.
- **Terminal and Run button** for the open file or a `package.json` script.
- **Code search** by keyword, and by meaning when the small search model is installed.

## Download

Installers for Apple Silicon Macs and 64-bit Windows are on the [releases page](https://github.com/cosminbegu/locode/releases). They are not code-signed, so macOS and Windows will warn you. On a Mac, if the app is blocked, allow it under System Settings > Privacy & Security.

You also need Ollama running, or `llama-server` from llama.cpp on your PATH or in a `llama.cpp` folder in your home folder.

## Run from source

You need [Node.js](https://nodejs.org) 24 or newer, and either Ollama running or `llama-server` from llama.cpp.

```sh
git clone https://github.com/cosminbegu/locode.git
cd locode
npm install
npm start
```

locode looks for a chat model on ports 8080, 8183 and 11434 of your computer. You can also start a `.gguf` file from your home folder, or from `models` inside it, by clicking the model name above the chat.

With llama.cpp, the **Install** button downloads two small models (about 4 GB) for autocomplete and search. With Ollama, name the models to use in the settings file.

## Build installers

```sh
npm run dist:mac
npm run dist:win
```

The results are written to `release/`. They are not code-signed, so macOS and Windows may warn when you open them.

## Settings

Most settings are on the settings page (the sliders button above the chat). They are stored in `~/.config/locode/config.json`:

```json
{
  "chatUrls": ["http://127.0.0.1:8080"],
  "ollamaFimModel": "qwen2.5-coder:1.5b-base",
  "ollamaEmbedModel": "nomic-embed-text",
  "modelDirs": ["/path/to/models"],
  "contextLimit": 65536
}
```

Every setting is listed in [src/config.ts](src/config.ts).

## Safety

**Unattended** lets the model run any command with your user account's permissions, without asking. Web pages it reads can contain text that tries to mislead it, so use it in projects you have a copy of. File edits are limited to the project folder, but commands are not. Undo covers file edits only, not what a command or MCP server did. The setting is remembered for each project.

The model opens web pages without asking, but asks before it clicks or types. You can change both in the settings. On macOS you can also limit its commands to the project folder, with or without internet. These limits do not exist on Windows yet.

If you list the systems you are authorized to test, locode asks before a command, page or tool names another one. With **Unattended** on, it refuses instead. This is a reminder, not a firewall: it cannot see addresses that a script works out by itself.

Checkpoints leave out files that Git ignores and files over 20 MB.

MCP servers you add yourself start with the app. Servers that come with a project or a plugin stay off until you switch them on, because starting one runs a program on your computer. Tokens and API keys you enter are stored as plain text in the settings file, which only your user account can read. To keep an API key out of that file, enter `${NAME}` and set an environment variable with that name.

With an online model service, your messages and every file the model reads are sent to that company. locode never switches from a local model to an online one by itself. This includes the page in the built-in browser, so do not leave a private page open there while you use an online model. Sign-ins in that browser are kept in memory only and end when you close the last browser tab. If you choose an online model for a job in Settings, such as making plans, it gets the text for that job even while the chat uses a local model.

Searching for models contacts huggingface.co. Checking for a new version contacts GitHub, and the daily check is off until you turn it on.

## Development

```sh
npm test         # tests
npm run check    # types
npm run tui      # terminal version
```

## Licence

[MIT](LICENSE)

File icons are from [Material Icon Theme](https://github.com/material-extensions/vscode-material-icon-theme), MIT License.

The installers include [Pyright](https://github.com/microsoft/pyright) (MIT), [TypeScript Language Server](https://github.com/typescript-language-server/typescript-language-server) (Apache-2.0 and MIT) and [TypeScript](https://github.com/microsoft/TypeScript) (Apache-2.0). Their licence files are next to them.

## Run a task without the window

This does one task without asking anything, prints what happens and ends with exit code 0, or 1 if something went wrong or a check for humans stopped it. It fits schedules and scripts. A model server must be running.

```sh
# Mac app
/Applications/locode.app/Contents/MacOS/locode --run "Update the prices in prices.csv from our shop" ~/my-project
# From the source code
bin/locode run "Update the prices in prices.csv from our shop" ~/my-project
```

On Windows, start `locode.exe` with the same `--run "task" folder`. The conversation is saved in the project, so you can read it later in the window.

The program ends with exit code 1 if the task failed, was blocked, or claimed something that locode could not confirm.

## Web tasks and schedules

Open **Tasks** at the bottom of the window.

- Web tasks are Python scripts in `.locode/web` in your project. You can read and change them. Run one from the source code with `bin/locode web "name" folder`.
- Passwords that the model typed are not written into the script. They are kept unencrypted in `~/.config/locode/web-secrets.json`, which only your user can read. Saved sign-ins are the better choice where they work.
- Running a web task again really does everything again, including orders. locode never repeats one by itself, except on a schedule that you set.
- Schedules run while locode is open. With "Keep running in the background" it stays active after you close the window: in the menu bar on a Mac, or next to the clock on Windows. A missed run is made up for once. locode does not start by itself when you sign in to your computer.
- If no model is running, a scheduled task starts the local model you last started from that project.
- Saved sign-ins are kept in `~/.config/locode/chrome`. Anyone who can read that folder can use those accounts.
