# AgentDeck

Monitor Claude Code and Codex sessions from an M5Stack Cardputer ADV or a browser on your Mac

[Quick start](#quick-start) · [Device controls](#device-controls) · [Questions and approvals](#questions-and-approvals) · [Подробное руководство на русском](README.ru.md)

Your agents keep running on the Mac. When one needs input, the ADV can sound an alert and show the request. Pick a session to read its latest messages, check the branch and CI status, or send a reply by keyboard or voice

<p align="center">
  <img src="docs/images/simulator.png" width="720" alt="AgentDeck simulator showing Codex and Claude side by side with activity and context usage">
</p>

## Quick start

Use a Mac with **Node.js 24** and a local Claude Code or Codex session. Run the commands below from the repository root. The bridge uses Node.js built-in modules

### Try the offline demo

Open [simulator/index.html](simulator/index.html) from your local checkout in a browser. The demo uses fictional sessions and needs no running services. Press **L** to browse sessions or **F** to inspect the selected repository. The screenshots here show the Russian-language demo

Press **U** in the offline demo. Use **Left/Right** to switch between seven OTA scenarios and **Space** to step through simulated restarts. **D** opens diagnostics. Use **Left/Right** there to switch pages and **R** to refresh. **R** on the update screen opens a sample archive. The examples use fictional builds and never contact an ADV

### Connect to your sessions

```sh
node bridge/server.mjs
```

Open [the simulator](http://127.0.0.1:8764/) on the same Mac. It works without a Cardputer and connects to **real local sessions**. Messages you send can reach a running agent

### Pair a Cardputer ADV

1. Install [PlatformIO Core](https://docs.platformio.org/en/latest/core/installation/index.html) and build the firmware in another terminal

   ```sh
   pio run -d firmware
   ```

2. Keep the generated `firmware/.agentdeck/key` private. The build embeds it in `firmware/.pio/build/adv/firmware.bin`. Use this same checkout for the firmware and both Mac processes

3. If you use M5Launcher, install **only** `firmware.bin` in a suitable free app partition. Back up your device first. A full PlatformIO upload can overwrite the bootloader and partition table. The [A/B update layout](README.ru.md#обновление-agentdeck-по-wi-fi) is optional and specific to this project

4. Start the bridge as above. If it was already running before the first build, restart it with Ctrl+C and `node bridge/server.mjs` to load the pairing key. In the second terminal, start the device service

   ```sh
   node bridge/cardputer.mjs "$(ipconfig getifaddr en0)"
   ```

   Replace `en0` with the Mac’s active LAN interface if needed. Keep both processes running

5. On the ADV, press **W**, select a 2.4 GHz network on the same subnet as the Mac and press **Enter**. When **LOCAL** appears, press **L**, highlight a session and press **Enter** to select it. Press **Enter** again on the home screen to read its history

If you see **FIND MAC**, press **H** for diagnostics. Check the interface address, macOS local network access and inbound UDP and TCP on port 8765. Keep the simulator on loopback. For access away from home, read the [optional Tailscale Funnel setup](README.ru.md#удалённое-подключение-через-tailscale-funnel)

## Bridge health

Run `curl -sS -H 'X-AgentDeck: 1' http://127.0.0.1:8764/health` on the Mac. This reads local counters without refreshing sessions, claiming a request or announcing a device. A missing or replaced approval socket returns HTTP 503. With a working socket, `degraded` means a recent session list was unavailable and `idle` means at least one source has no sample in the last minute

Session timings include cache hits. Counts start at Bridge launch and `p95Ms` covers up to 100 recent measurements per operation. Check `pending`, `droppedConnections`, `queueFull`, `notices`, `delivery`, `approvals` and `resultWrites` separately. One request can contribute several events. A successful write cannot prove that a form was displayed or a decision reached the caller. Requests that never reached Bridge are invisible here

## Device controls

On ADV v1.25 the yellow plug beside the battery percentage indicates an active USB connection to a computer. A power adapter or a sleeping host may supply power without showing the plug. A green arrow appears when the filtered percentage gains at least two points and holds the gain for 15 seconds. It clears on a drop, USB disconnection, a sampling gap, a full reading or two minutes without another increase

[Cardputer ADV](https://docs.m5stack.com/en/arduino/m5cardputer/battery) cannot report charging current or charging state. The arrow shows a trend in the voltage estimate. Keep the top switch on to charge the battery

<p align="center">
  <img src="docs/images/sessions.png" width="48%" alt="Session picker showing three sample Codex sessions, their activity and elapsed time">
  <img src="docs/images/git.png" width="48%" alt="Git view showing a sample branch with one unstaged change and one conflict">
</p>

| From the home screen | What you can do |
| --- | --- |
| **L** · **Enter** | Choose a session and read its history |
| **F** | Check the branch, changes, CI and GitHub PR or GitLab MR status |
| **E** · **V** | Type or dictate a message |
| **Fn+A** | Inspect an action, check the last answer with **T** or open history with **H** |
| **Fn+Q** | Answer a multiple-choice question |
| **J** · **Q** | Review notification events or read cached conversations |
| **R** | Record a voice draft or review the outbox |
| **Fn+M** | Check microSD space and open a storage category |
| **O** · **H** | Adjust display and sound settings or diagnose connectivity |
| **U** then **D** | Open updates, then inspect partitions and self-test status |
| **U** then **R** | Browse tested firmware builds from the paired Mac |

For [CI and pull request status](README.ru.md#git-монитор-20-на-adv), configure `gh` for GitHub or `glab` for GitLab on the Mac. The local branch must track a remote branch with the same name

Claude sessions show **DIRECT**, **RELAY** or **READ ONLY**. A relayed message gives the agent a task. It grants no permission to act. Codex uses a queue. See [session input modes](README.ru.md#как-claude-получает-сообщения-с-adv)

With a microSD card, you can record while offline. After reconnection, review the transcript, choose the destination and confirm before sending. Treat the card as private because it can hold conversation history and recordings

## Questions and approvals

These features need explicit integration with each client. The full configuration examples below are in the Russian guide

- **Claude Code** — configure the [question hook](README.ru.md#вопросы-с-вариантами-ответа) and [approval MCP server](README.ru.md#подтверждения-claude-code-в-codex-desktop). [Native tool permissions](README.ru.md#разовые-разрешения-инструментов-claude-code) require a separate decision
- **Codex Desktop** — configure the MCP server for a trusted project. Use `ask` for choices and [`confirm_command`](README.ru.md#разовый-запуск-команды-codex-через-fna) for one exact command. Existing native prompts stay in the client

Check the session, working directory and proposed action before answering. A choice in **Fn+Q** never approves an action. The bridge routes Claude MCP approvals to one screen at a time. Requests sent straight to the Mac allow 15 minutes for a response. Requests sent to the ADV allow four minutes. If the ADV disconnects, check the Mac for the same request with its original deadline

Claude Code sends native Bash, file, web and MCP tool prompts through the `PermissionRequest` hook. Prompts sent to **Fn+A** allow two minutes, including any handoff to the Mac. Prompts sent directly to the verified originating Codex chat allow 15 minutes. Set the Codex `agentdeck_approvals` server's `tool_timeout_sec` and the Claude hook's `timeout` to 960 seconds to allow time for checks. Without a verified chat or a compatible ADV, Claude Code handles the prompt locally. The human review form and device can display sensitive arguments in full. Keep secrets out of tool inputs. For native permissions, show only the session, directory and tool in chat before opening the form. Explicit Git and publication requests still require a full preview

In v1.28 the Mac bridge can route a permission while Claude is still writing the tool call to its transcript. It matches the live hook's `prompt_id` to the relayed message and checks the exact tool and arguments again before accepting a decision. A conflicting transcript blocks approval. Each Bash invocation still needs its own decision when the guard asks, even after an explicit MCP approval

Claude Code can display the same permission in the terminal while the [PermissionRequest hook](https://code.claude.com/docs/en/hooks#permissionrequest) waits. Answer once in **Fn+A** or in the verified Codex chat and let Claude Code close the dialog. A subsequent MCP form asks for separate input on the Mac

Update both Mac services and install v1.24. The [MCP loader](README.ru.md#автоматическое-обновление-mcp) picks up committed changes between calls. Reconnect the server in Codex if it reports `reload needs reconnect`. To opt in, change the existing AgentDeck `PermissionRequest` matcher from `Bash` to `*` and keep your `PreToolUse` hooks. The same hook handles Bash and other tools. Large previews load one part at a time. Try **Fn+A Claude tool · демо** or **Fn+A Bash · демо** in the offline simulator. Press **Enter** to read, **← / →** for pages, **↑ / ↓** for parts and **Del** to return to the summary

In **Fn+Q**, focus a Claude option to read its preview as plain text. **[sub]** identifies a subagent question. Check the subagent ID on **CHECK** before sending. Ambiguous multiple selections and oversized forms stay in Claude Code

The optional [Notification hook](README.ru.md#уведомления-для-ответа-на-mac) shows **L Check Mac** for prompts that need attention on the Mac. Press **L** to find the Claude session marked **Mac prompt**, **Mac form** or **Mac browser**. Respond in Claude Code or the browser. The bridge keeps the hint while the same session waits, even if the ADV disconnects. A form response, browser completion or a fresh session list showing the wait has ended clears it. The hook sends no prompt text, links or answers. Try **L Mac · демо** in the offline simulator

For `approve focused`, read through the last page and return to **Brief** to allow one additional focused review of the displayed changes

After **Y** or **N**, the ADV shows the key press, receipt by the bridge and the decision separately. **R** on the result screen checks the status without resending your answer. Verify execution in the original session

**Fn+A → H** shows the last 32 completed device interactions held in bridge memory. Press **Enter** for timing and any known reason. **Mac route** means the bridge switched to the Mac. The history stops there and clears when the bridge restarts

### Reviewing a temporary copy on ADV

Claude Code and Codex Desktop can use the `scratch` MCP tool for a new, private working copy. Enable `scratch` in the client's tool list if restricted and reconnect MCP. In the offline [simulator](simulator/index.html), **Fn+A · Scratch** demonstrates the flow with sample data only

1. Call `scratch` with `{"action":"create"}` before making the copy. Use the returned root directly. Existing directories cannot be registered. Bridge keeps the registration in memory for the original session and project
2. Stop work in the copy. Call `scratch` with `action: "inspect"` and the exact `path`. Show the inventory, including dependencies, build outputs and any unique work, to the user. Check the source and backups independently. The comparison uses the project’s Git HEAD when available. Untracked entries in `node_modules` and `.next` are counted as groups and may contain unique files
3. Use `action: "delete"`, `target: "scratch"`, `path` and the inspected `digest` in the same tool. On **Fn+A → Delete scratch**, read every page with **Enter**, then return to **Brief**. **Y** submits one decision, **N** refuses it, **Esc** exits without deciding. During **Checking**, press **R** to read the result without submitting again
4. On `verification_required`, call `scratch` once with `action: "verify"` and the exact returned `id`, `path` and `digest`. Complete verification within 120 seconds in the same session and Codex turn. Only `approved` from this final check applies once to that root. Stop on any other result. The agent must still recheck the literal path, ownership, contents, mounts and active use immediately before acting. Follow local cleanup rules and permission prompts

Bridge never deletes anything. A restart loses registrations and decisions. Scratch requests require a compatible ADV and never transfer to a Desktop form. Each scan allows up to 500,000 objects and 60 seconds. Incomplete scans, unsafe objects and oversized previews grant nothing. Links inside the tree are fingerprinted without following them. Ordinary `delete → paths` keeps its checkout restrictions

## Development and releases

Run the bridge tests with Node.js 24 from the repository root

```sh
node --test
```

Before pushing, run `git ls-files --cached --ignored --exclude-from=.gitignore`. It should print nothing. This checks paths only. Review the actual diff for sensitive content as well

Share source code only. Keep `firmware/.agentdeck/`, `firmware/.pio/`, signed OTA packages and flash backups private. Signing verifies the package but does not hide the pairing key. See the [local OTA archive](README.ru.md#архив-ota-на-mac)

### Manage the OTA archive on the Mac

Run `node firmware/archive.mjs --current v1.26` from the repository root, substituting the version shown in **U → D**. The preview lists the exact files that could be removed and estimates their total size. It leaves the archive unchanged

The default history depth is five valid builds. Use `--keep 3` for one preview or run `node firmware/archive.mjs --set-keep 3` to save a new default. The latest release, the specified running build, the newest tested build and a tested predecessor for recovery stay protected even at depth one

To remove old packages, run `node firmware/archive.mjs --clean --current v1.26` in a Mac terminal with the actual running version. Review the list before typing the exact one-time phrase. Any other answer cancels. The command checks the archive again before deleting files. Keep your backup separate because deletion is permanent

### Keep a utility in slot A

Starting with v1.29, AgentDeck runs in **B** after a successful update. **A** can hold a trusted utility or an AgentDeck backup. Both slots stay at 1,536 KiB. Back up the entire device and keep the signed packages for both slots on the paired Mac. Update the Cardputer service before installing the first compatible build

**First upgrade from B.** Older firmware will overwrite A without checking for a utility. Verify that A is empty or contains a replaceable AgentDeck backup before starting. After the first restart, wait for **Valid** and **Self-test passed** in **U → D**. Exit OTA and reopen **U**. On **FINISH OTA SETUP**, check the two versions before **Enter** copies A over the old B. Wait for the second self-test and check that both **Run** and **Boot** show **B**

**B Undefined** on the setup screen means the old build has a boot record without a confirmation flag. Only the first migration can replace it. Both images must match their signed manifests, the boot records must show a direct move from B to A, and A must be valid and pass its self-test. **Esc** keeps the old B. A missing or rejected record blocks the copy

**Recovery from an interrupted first migration.** If v1.29 keeps reporting **Boot selection blocked** after copying A to B, leave the confirmed A intact. Keep a verified full backup before any repair. A qualified recovery installs the paired, signed v1.30 image in the inactive B for a trial boot while preserving A, settings, partition layout and the original journal. A normal upload or a factory reset is unsafe here

Keep the paired Mac online with the signed v1.30 package. Wait for **Run B**, **Boot B**, **Valid** and **Self-test passed** in **U → D**. Exit and reopen **U**. On **FINISH RECOVERY**, **Enter** closes the interrupted journal after rechecking the images, boot records and original migration. **Esc** leaves it pending. This step keeps v1.29 in A and does not restart the device

From v1.30 the OTA journal stores image details once and alternates compact progress records. **NVS space low** means the settings partition lacks headroom. **NVS allocation failed** means storage rejected the write even with enough reported space. Keep the working slot and settings intact and check the journal before retrying

**Check before updating (v1.31).** Press **U → D** for the partition layout and boot status. Press **Left** or **Right** to open **OTA CHECKS**. The second page shows slot A, the journal stage and space for a new cycle. **NVS usable** counts entries after reserving a 126-entry page for compaction. A new cycle needs 45 usable entries. **New cycle margin +3** means three entries remain above that threshold. An active journal must be resolved first

With a confirmed B and the paired Mac online, the ADV compares the images against signed metadata and checks the microSD copy of any recognized utility. Treat an unverified version as a hint only. **Precheck passed** applies to this snapshot. After 30 seconds, or after changing cards, use **R** to check again. **Enter** does nothing here. **D** or **Esc** returns to OTA. Installation checks the selected release and prerequisites again before writing

**Freeing NVS space after an update (v1.32).** Once a cycle finishes, the ADV reads back both journal entries and checks that each is valid and idle before removing the shared `otaBinding` record. This typically frees 24–25 NVS entries. The partition layout, settings and 45-entry threshold stay the same. The firmware running before the upgrade still needs enough space to start the cycle

If **cleanup pending** appears, check **U → D → Right**. Close the OTA menu after checking. The ADV retries cleanup after the next successful boot if the journal is idle. Keep the settings intact and avoid repeating the installation just to free space

**Subsequent updates.** If a utility is already in A, register its exact, reviewed standalone ESP32-S3 image on the Mac. For example, replace the file and hash below with the trusted original and its independently verified 64-digit lowercase SHA-256

```sh
node firmware/utility.mjs --sign /path/to/FieldTool.bin "VERIFIED_SHA256"
```

Keep the identical file at `/Utilities/FieldTool.bin` on microSD. The command signs a description locally. It does not install the utility. A signature identifies the image and provides no isolation from the rest of the device. Never put an AgentDeck firmware image or a flash backup on the card

1. After using M5Launcher, boot B. If **RECHECK BOOT B** appears, **Enter** rechecks the layout and signed image before marking B valid. Reopen **U**. Stop if the layout, boot record or contents of A cannot be verified
2. Check the versions, utility name and **microSD verified** on **U**. **Enter** starts **B → A → B**. Keep the card in place, power connected and the Mac online. Each restart requires at least 60 seconds and fresh session data. Exit **U → D** to let the cycle continue
3. After the second check, **B valid - utility ready** means the original utility was restored to A. If A was empty or held a recognized backup, it keeps a copy of AgentDeck instead

If the card is missing, reinsert the original and reopen **U**. Review **RESUME OTA** before pressing **Enter**. If B fails its trial boot, keep the working A intact. An unrecognized partial write blocks automatic recovery. See the [detailed recovery steps](README.ru.md#цикл-обновления-с-утилитой-в-a)

### Save a missing utility copy from A (v1.40)

On a confirmed B, open **U → B** from **Up to date**. When an update needs a missing copy, the same check runs during review. Keep the paired Mac online. AgentDeck checks the idle journal, layout, signed B and exact signed utility in A. A reserve firmware image or an unknown app cannot be exported

1. On **SAVE A TO /Utilities?** check the filename, byte count, free space and both lines of SHA-256. Press **Y** within 60 seconds to save or **Esc** to cancel
2. Keep the card and power connected. The worker rechecks the card and space, creates the directory if needed and writes only the utility bytes to a new `/Utilities/ADBACK.TMP`. It reads the file back, verifies its size and SHA-256, renames it without replacing an existing file and verifies the final copy again
3. After **Copy verified - reopen OTA**, use **Esc → U**. Review the update or select the archive entry again. Saving a copy leaves both slots unchanged and never starts installation

If a conflicting file or a leftover temporary file blocks the operation, keep it and inspect it on the Mac. A failed save can leave a temporary file. Recheck the card before continuing. OTA requires a verified copy of the utility before it can overwrite A

### Check utility recovery with SlotCheck (v1.33)

SlotCheck is a standalone, display-only test app for the existing 1,536 KiB A slot. It skips Arduino's automatic NVS initialization and boot confirmation. It needs no pairing data or network. Use a verified full flash backup, confirmed B and a replaceable A before testing

```sh
pio run -d firmware/slot-check -e slot-check
node firmware/slot-check/check.mjs
```

1. Review the build and compare the SHA-256 with an independent hash of `firmware/slot-check/.pio/build/slot-check/firmware.bin`. Save that file as `SlotCheck.bin`, sign its description as above and verify the identical copy in `/Utilities/` on microSD. Keep the original file for the entire test
2. In M5Launcher, install from SD only if the full target label identifies A. The launcher can rename A and rewrite the partition table. Keep power connected. Cancel if the choice is ambiguous or involves B, removal, resizing or moving partitions. Never use a full PlatformIO upload
3. Check **SLOT A OK** and the first 12 SHA-256 digits. Boot AgentDeck B through M5Launcher. **Need confirmed B** means identification of A is still pending. Leave diagnostics and follow the **RECHECK BOOT B** step above if offered. Reopen **U → D → Right** and check the utility name, **microSD verified** and **Precheck passed** before updating from B
4. Compare the fingerprint on **B valid - utility ready** with the original. **U → D → Right** repeats the check against flash, the signed description and the card. The prefix disappears when the check expires. Use **R** to refresh. Versions before v1.33 omit the fingerprint
5. Launch the installed utility again from M5Launcher and compare the screen with step 3. Return to B and recheck its boot state. Stop on any mismatch. The short prefix is a visual aid only. The firmware checks the complete digest

For a second build, use a distinct name such as `SlotCheck2.bin` when saving, signing and copying the utility. Keep the original file and its signed description. Install only after checking the target as in step 2

SlotCheck sets the four ADV microSD pins to inputs with internal pulls before starting the display. It checks that CS is high before changing the other pins. The line below the fingerprint shows a single sample after image verification. Expected idle levels are **CS1 CLK0 MOSI1 MISO1**. A yellow line or **SD pin setup failed** calls for inspection. **SLOT A OK** only checks the image in A. SlotCheck does not mount the card or send SD commands

To test the handoff, open SD in M5Launcher, launch SlotCheck and record the pin levels. Keep power connected and use RST to reenter M5Launcher. Check that SD opens again before launching AgentDeck B. Repeat with the same power source and B in place of SlotCheck, waiting for transfers and any OTA cycle to finish before RST

### Recover microSD after switching apps (v1.39)

After a CMD0 timeout, the SD worker checks the bus at 400 kHz. It waits for the card to release MISO, clocks out at least one block and requires eight consecutive FF bytes before sending CMD0. If the card stays silent or rejects the command, the worker retries at 100 kHz

For **SD 01 / 00**, a busy first probe also leads to a 100 kHz check. If that fails, the worker detaches SPI, checks the idle pins, tries GPIO once if clear and reconnects SPI. At 100 kHz and through GPIO, the worker can clock up to 64 extra bytes with CS high and up to 8,192 bytes in the initial window with CS low. In the second phase it checks a 600 ms timeout every 64 bytes. Only a CMD0 idle reply and a released bus allow normal initialization to resume. For **SD 01 / FF**, GPIO is reserved for two silent replies. Card identity, volume and journal checks still apply

Press **J**, then **D** if the log opens. The microSD screen shows the latest checks at **400** and **100** kHz and through **GPIO**. **Held** means unexpected pin levels, **Low** means all bytes were zero and **Busy** means at least one byte was nonzero but the release condition was never met. **NoRsp** means silence after CMD0, **Reject** an unexpected reply, **Idle** a successful reset and **–** a skipped check. The SD error age tracks the last driver failure. The countdown tracks the next retry

Press **→** for all probes from the same attempt. This reads a snapshot without requesting a retry. **00**, **FF** and **Oth** count zero, all-one and other bytes while CS is low before CMD0. **Max** is the longest consecutive run of FF. **Win** is the longest run ending at byte 515 or later, including any earlier bytes in that run. **Free** means Win reached at least eight, **Bytes** the byte limit, **Time** the time limit and **Both** both limits at once. The short check allows 523 bytes. The **ms** row gives elapsed time in bus order. With no bytes read, the table shows Held or a dash

Press **←** from microSD for **MISO**. **Byte** and **Hex** show the one-based position and value of the sole nonzero byte before CMD0. A dash means zero or multiple nonzero bytes, or no read. The six MISO levels run left to right in time order. They cover the instant before selection, just after CS goes low, after the first byte, just before deselection, just after CS goes high and after the final eight clocks

On **SD 01 / 00**, if all three checks reach their limit with just one nonzero byte each and no FF, the worker keeps CS low and MOSI high. It polls slowly for up to two more seconds or 1,536 extra bytes, whichever comes first. **Wait after** shows the initial byte count, extra bytes and total GPIO read time. All counters include the extension. A late release must still meet the same eight-FF rule before CMD0

The [Cardputer-Adv schematic, sheet 1](https://m5stack-doc.oss-cn-shenzhen.aliyuncs.com/1178/Sch_M5CardputerAdv_v1.0_2025_06_20_17_19_58.pdf#page=1) connects J3 pin 4 directly to the shared 3.3 V supply. **CS+** tests whether the card becomes ready after extra clocks while deselected. It leaves power on and runs once per qualifying retry without restarting the ADV

**CS+** appears only after the extended GPIO wait when all three probes still report **Busy**, a single nonzero byte `80` at position 1 and MISO `110001`. At 400 kHz, the worker sends up to 4,096 extra FF bytes with CS high. An unexpected input byte or pin check stops the burst with **Held**. On success the worker starts a fresh short probe. The extra bytes count toward **CS high** only. The eight-FF check starts over after selection. **Idle** confirms the CMD0 reply. Check **Recovered** and **Auto** to confirm unattended recovery

USB prints one `DECK sd=probe` line per reset attempt. The header gives the attempt, last driver error and `auto=1` if no retry was requested during this outage. The field `w` gives the GPIO byte count before slow polling, or zero when skipped. Each of the first three probes reports `result/stop,total,00,FF,max,win,ms,pins,reply,MISO,byte:hex`, or `-` if skipped. Three hex digits sample the pins before selection, after selection and after release. Bits 3 to 0 represent CS, CLK, MOSI and MISO. Only the first sample applies if GPIO stopped before selection. A dash in the reply field means CMD0 was never sent. MISO packs the six samples into bits 5 through 0 in hex. Subtract 00 and FF from the total for Oth. Only a single nonzero byte can appear in the last field The optional suffix `cs=extra,result,total,win,MISO,byte:hex,reply` gives the extra byte count with CS high and the result of the new probe

To verify unattended recovery after **SD 01 / 00** or **SD 01 / FF**, leave power and the card in place. Do not press **R** or restart. Look for **Recovered** and **Auto** with the corresponding SD error in **J → D**, then check that **Fn+M** can scan the card. **Requested** means a retry was requested during this outage, even if a later scheduled attempt succeeded

To compare power sources, start with a readable card and no transfers or OTA in progress. Repeat the same switch from AgentDeck B to the installed SlotCheck app and back through M5Launcher on battery, with a USB charger and with a Mac. Keep the chosen source connected throughout each run. Open **J** and press **D** if the log appears. Record **Tries**, **Recoveries** and the last error before pressing **R** or restarting. **Ready** on the first try and **Recovered** after retries are distinct results. Check **Fn+M** and revalidate B as needed before the next update

### Restore an older build

On v1.26 or later, wait for **Valid** and **Self-test passed** in **U → D**, exit and reopen **U**, then press **R**. Only older builds with signed metadata and a local `tested` mark for the exact image are eligible. On cycle-capable firmware, start from B and choose another compatible build from v1.30 onward that understands the compact journal. Earlier clients can restore builds from v1.14 onward

Use **Up/Down** to choose a build. **Enter** opens a preview. Check the version, slots and utility copy. **Esc** cancels. Only **Y** within 30 seconds starts the restore. Starting with v1.29 the same two-restart cycle replaces both firmware copies and restores the utility if present

Normal **U** updates still require a newer version. Use that path to return to the latest release, including from versions that lack the archive menu

[MIT license](LICENSE) · [Third-party software](THIRD_PARTY.md)
