# Headless Mode cho Freebuff CLI

Tính năng cho phép chạy Freebuff **không tương tác** (headless) — gửi 1 prompt và in kết quả ra stdout, thay vì mở TUI. Dùng được từ script/CI/tool khác.

```
freebuff -p "list files in current directory"
freebuff -p "..." --output-format json
freebuff -p "..." --cwd C:\path\to\project
freebuff -p "..." --continue
```

- Exit code: `0` = thành công, `1` = lỗi (chưa đăng nhập, session bị chặn, run lỗi).
- Output `text` (mặc định): stream text trực tiếp + `\n` cuối.
- Output `json`: mỗi event 1 dòng JSONL (start/text/finish...) + dòng cuối là `runState.output`.

## Files đã thay đổi

| File | Mô tả |
|------|-------|
| `cli/src/cli-args.ts` | Thêm `-p, --prompt <prompt>` và `--output-format <text\|json>` cho branch Freebuff; `ParsedArgs.outputFormat`; `initialPrompt` nhận giá trị từ `-p` |
| `cli/src/headless.ts` | **Mới** — module `runHeadless()`, logic chính |
| `cli/src/index.tsx` | Sau `initializeSkillRegistry()`, nếu `IS_FREEBUFF && initialPrompt` → `runHeadless(...)` rồi `process.exit(exitCode)` (không vào TUI) |

## Cách hoạt động (`headless.ts`)

1. **Auth**: `getAuthTokenDetails()` → token từ `~/.config/manicode/credentials.json` (hoặc `CODEBUFF_API_KEY`). Thiếu token → lỗi, exit 1.
2. **Session gate** (`ensureFreebuffSession`): 
   - GET probe `/api/v1/freebuff/session`; nếu đã `active` → dùng lại instance hiện có.
   - Nếu `none` → POST claim slot với model đang chọn (`getSelectedFreebuffModel()`).
   - `model_locked` → DELETE rồi POST lại 1 lần.
   - `country_blocked`/`banned` → in lỗi, exit 1.
   - Set session store + `recordFreebuffInstanceOwner()` để `getFreebuffInstanceId()` hoạt động.
3. **Client**: `getCodebuffClient()` (singleton, dùng `apiKey` từ auth).
4. **Agent**: `getAgentIdForMode('LITE')` → root base3 theo model đang chọn (vd `base3-free-mimo`). Load agent defs bằng `loadAgentDefinitions()`.
5. **Run**: `client.run(runConfig)` với `costMode: 'free'`, `extraCodebuffMetadata: { freebuff_instance_id }`, `fileFilter` chặn file nhạy cảm (`isSensitiveFile`).
   - `handleStreamChunk`: string = root text → in; subagent_chunk → in (text mode).
   - `handleEvent`: json mode in event nếu `type !== 'text'` (text bị trùng với stream chunk nên bỏ qua).
6. **Kết thúc**: in output cuối (`structuredOutput` → JSON; json mode → `runState.output`; error → stderr + exit 1). `releaseFreebuffSlot()` + `drainClientLogs()`.

## Cập nhật khi upstream đổi (main quy trình cho agent khác)

Repo này = **fork** của `CodebuffAI/freebuff`, nhánh `headless`. Remote:
- `origin` = `https://github.com/micharel09/freebuff`
- `upstream` = `https://github.com/CodebuffAI/freebuff`

```bash
# 1. Kéo code mới từ upstream vào branch headless
git pull upstream main

# 2. Nếu conflict → git báo file nào; sửa thủ công rồi:
#    git add <files> && git commit

# 3. Build lại binary để đảm bảo vẫn compile được (xem phần Build)
# 4. Push lên fork
git push origin headless
```

### Nếu cần tái tạo patch từ đầu

```bash
git add -N cli/src/headless.ts          # đưa file mới vào diff
git diff HEAD > headless-mode.patch
# CHÚ Ý: file này sẽ bị lưu UTF-16 trên PowerShell!
# Chuyển về UTF-8 (không BOM) + LF trước khi git apply:
#   [System.IO.File]::WriteAllText(path, content, (New-Object System.Text.UTF8Encoding($false)))
```

Áp patch trên repo khác:
```bash
git apply --3way --whitespace=nowarn headless-mode.patch
```

## Build binary Freebuff

Yêu cầu: **Bun trên PATH dạng `.exe`** (vd `~/.bun/bin/bun.exe`). Bun cài qua npm tạo `.cmd` wrapper mà `spawnSync('bun')` trong `build-binary.ts` không resolve được trên Windows.

```powershell
$env:PATH = "$env:USERPROFILE\.bun\bin;$env:PATH"
# Env bắt buộc (trích từ freebuff.exe đã build sẵn):
$env:FREEBUFF_MODE = "true"
$env:NEXT_PUBLIC_CB_ENVIRONMENT = "prod"
$env:NEXT_PUBLIC_CODEBUFF_APP_URL = "https://www.codebuff.com"
$env:NEXT_PUBLIC_FREEBUFF_APP_URL = "https://freebuff.com"
$env:NEXT_PUBLIC_SUPPORT_EMAIL = "support@codebuff.com"
$env:NEXT_PUBLIC_POSTHOG_API_KEY = "phc_tug7g8yc10qNestK14QV8WyKwjfEl6vwzIbJkBdqeHS"
$env:NEXT_PUBLIC_POSTHOG_HOST_URL = "https://us.i.posthog.com"
$env:NEXT_PUBLIC_GRAVITY_PIXEL_ID = "679a2a98-1a9e-4c6a-a726-25d49cf129eb"
$env:NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY = "pk_live_51Q0SA5KrNS6SjmqWMgRE0ar5v6cMvtizkyY3mXjYaZsU6AG9ctpNPKZMVf6xFK2ngqwkt8rHNIQgNiCFSbRdGb9Z00QEo13rfx"
$env:NEXT_PUBLIC_STRIPE_CUSTOMER_PORTAL = "https://billing.stripe.com/p/login/cN22bea8W6Ra2is144"
$env:NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION_ID = "test"
$env:NEXT_PUBLIC_WEB_PORT = "3000"
$env:NEXT_PUBLIC_TURNSTILE_SITE_KEY = "test"
$env:NEXT_PUBLIC_RECAPTCHA_V3_SITE_KEY = "test"

bun install                          # lần đầu / khi package thay đổi
bun freebuff/cli/build.ts 0.0.1-headless
# Output: cli/bin/freebuff.exe + cli/bin/tree-sitter.wasm
```

### Lấy lại env vars khi upstream thay đổi (không phải đoán)

Env vars được **bake vào binary** lúc build. Để lấy lại từ binary đã cài:

```powershell
$bytes = [System.IO.File]::ReadAllBytes("C:\Users\ADMIN\.config\manicode\freebuff.exe")
$text  = [System.Text.Encoding]::UTF8.GetString($bytes)
$idx   = $text.IndexOf('NEXT_PUBLIC_SUPPORT_EMAIL:"support@codebuff.com"')
$text.Substring($idx - 200, 700) -replace '[^\x20-\x7E]', ' '
```

## Test nhanh (không cần build binary)

```powershell
$env:PATH = "$env:USERPROFILE\.bun\bin;$env:PATH"
# set FREEBUFF_MODE + các NEXT_PUBLIC_* như trên
cd cli
bun run src/entry.ts -p "just reply with the word DONE" --output-format text
bun run src/entry.ts -p "what is 2+2? reply with just the number" --output-format json
bun run src/entry.ts --help          # xác nhận -p/--output-format hiện trong help
```

## Typecheck

```bash
cd cli
bun run typecheck
```

Lỗi `react-dom/server` / `tar` trong `src/**/__tests__` là **pre-existing**, bỏ qua — chỉ quan tâm lỗi ở `headless.ts`, `cli-args.ts`, `index.tsx`.

## Test CLI args trực tiếp

```ts
import { parseArgs } from "./src/cli-args.ts";
parseArgs({ argv: ["node", "freebuff", "-p", "hi", "--output-format", "json"], isFreebuff: true })
// -> { initialPrompt: "hi", outputFormat: "json", initialMode: "LITE" }
```

## Lưu ý / bẫy đã gặp

- **Bun npm vs Bun exe**: dùng `~/.bun/bin/bun.exe`, đừng dùng bun từ `node_modules` (chỉ có `.cmd`).
- **Patch file UTF-16**: PowerShell `>` hoặc `git diff > file` tạo UTF-16 — git không đọc được. Phải chuyển UTF-8 no BOM + LF.
- **CRLF**: `--whitespace=nowarn` để git apply không kêu trailing whitespace.
- **config dir**: `~/.config/manicode` (env `prod`) — chứa `credentials.json` (auth), `settings.json` (model mặc định), `freebuff.exe` (bản cài), `freebuff-instance-owner.json`.
- **Đừng build chồng lên binary đã cài** (`~/.config/manicode/freebuff.exe`) nếu không muốn phá bản TUI đang dùng. Binary tự build nằm ở `cli/bin/`.
- Khi chạy headless, server gọi model mặc định trong `settings.json` (hiện tại `mimo/mimo-v2.5`).