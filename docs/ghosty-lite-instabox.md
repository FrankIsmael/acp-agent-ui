# ghosty-lite on instabox

How Robbie's agent runs on the instabox box `robbie-agent` (`m_agqupf2nhgt5exp4trttq2fdme`):
the `ghosty-lite` Docker image, pulled from GHCR, runs as one container inside the box.
The image is built elsewhere; the box only pulls and runs it.

Two boxes run this setup. The rest of this doc uses `robbie-agent`; on `robbie-chat` swap the
id, URL and Linux user.

| Box | id | Linux user | Prompt | Use |
|---|---|---|---|---|
| `robbie-agent` | `m_agqupf2nhgt5exp4trttq2fdme` | `user` | lathe job writer | `/lathe` experiment (moved to the `lathe` branch) |
| `robbie-chat` | `m_agqyh42q2louic5pzo7sfvijka` | `ifrank` | `scripts/system-prompt.md` | Robbie chat (since Oct 28, 2026) |
| `robbie-shop` | `m_agq24spwemabk664ldlyhdzfci` | | `scripts/shop/system-prompt.md` | Clothing-store sales assistant, reserved for one invite (`ACP_SHOP_INVITE`) |

`robbie-chat` has its own `ACP_AGENT_TOKEN` and `ACP_MAX_SESSIONS=4` (the relay's default,
`/opt/goose/dist/relay.js`). It is on the free plan, so its idle pause is fixed at 30 min and
`instabox auto-suspend` / `ACP_IDLE_MS` cannot change it.

The app can be configured with several boxes running the same agent (`ACP_BOXES`, see
`.env.example` and `app/.server/box-config.ts`). New conversations go to the reachable box
with the most free slots; a conversation reopens only on its own box. Both boxes number their
sessions alike (`20261028_1` exists on both), so every new conversation gets an app id
(`/c/k7f3q9`) and `.data/conversations.db` remembers its box; older links with an agent id open
on the first box (`app/.server/conversation-ids.ts`). History merges
`session/list` from every box; a box that is down keeps its last known rows, and they open
again once it is back. Every shared box must run the same prompt, skills and model, or Robbie
changes depending on where a user lands. A box with `ACP_<NAME>_INVITE=<label>` is the
exception: it is out of the shared pool and only the guest of that demo invite lands there
(`robbie-shop`), so it runs its own prompt.

```
app ──wss + token──▶ https://3100-agqupf2nhgt5exp4trttq2fdme.instabox.tech/acp
    (instabox port) ──▶ box 127.0.0.1:3100 ──▶ container `gl` :3000 (front) ──▶ ghosty serve ──▶ Claude Code
```

## 1. The image

| | |
|---|---|
| Image | `ghcr.io/frankismael/ghosty-lite:0699447-amd64` (private) |
| Built from | sandbox-host `0699447` (`fix/claude-skills-per-conversation`) + ghosty-lite fork `3006831cb` |
| Binary only | `ghcr.io/frankismael/ghosty-bin:3006831cb-amd64` (only needed to build the image) |
| Arch | **amd64 only.** instabox boxes are x86_64; Mac and Oracle Ampere need an arm64 build |

To build a new one, follow `sandbox-host/docs/ghosty-lite-local-e2e.md` steps 1–2 on an
**x86_64** machine (for `ghosty-bin`, keep the fork's `x86_64` target and only lighten the
cargo profile). Then tag and push:

```bash
docker tag ghosty-lite-local:test ghcr.io/frankismael/ghosty-lite:<sbh-sha>-amd64
docker push ghcr.io/frankismael/ghosty-lite:<sbh-sha>-amd64   # gh token needs write:packages
```

## 2. One-time box setup

The box uses the `agent-browser` template, which comes with Docker. On this box Docker 29 keeps images in
containerd's store on the 16 GB root disk, and the first build filled it. Move both stores to `/data`:

```bash
echo '{"data-root":"/data/docker"}' | sudo tee /etc/docker/daemon.json
sudo systemctl stop docker docker.socket containerd
sudo cp -a /var/lib/containerd /data/containerd && sudo rm -rf /var/lib/containerd
sudo ln -s /data/containerd /var/lib/containerd
sudo systemctl start containerd docker
```

Pull the image with a token that only has `read:packages`:

```bash
echo "$GHCR_TOKEN" | docker login ghcr.io -u FrankIsmael --password-stdin
docker pull ghcr.io/frankismael/ghosty-lite:0699447-amd64
```

## 3. The folder: `/data/workspace/ghosty-lite/`

| File | What |
|---|---|
| `run.sh` | Recreates the container. Run it after any change below |
| `lite.env` (0600) | Container env. Read only at create time |
| `data/` | The container's `/data`: prompt, conversations, skills, repo. Survives recreating the container |
| `data/agent/PROMPT.md` + `PROMPT.mode` | Robbie's prompt (`scripts/system-prompt.md` without its leading comment), mode `replace` |
| `data/work/robbie.png` | Icon (`public/favicon.png`) |
| `ghosty-prompt-hooks` | The template's hooks with their `HINT` paragraph removed, mounted read-only over the image's copy |
| `image.ts` | Copy of `mcp/image.ts`, served inside the container on `127.0.0.1:4123` |
| `update-skills.sh` | Clones or pulls `SKILLS_REPO_URL` into `data/repo` and links each `.agents/skills/*` into `data/agent/skills` |
| `say` | Test helper: `./say "hola" [sessionId]` (talks to `localhost:3100/message`) |

`lite.env`:

```bash
CLAUDE_CODE_OAUTH_TOKEN=...      # claude setup-token
GHOSTY_PROVIDER=claude-acp
GHOSTY_MODEL=haiku
GOOSE_MODE=approve
ACP_AGENT_TOKEN=agt_...          # = the app's ACP_SECRET
GS_RENDER_URL=...                # PDF / PNG / slides
TIGRIS_ACCESS_KEY_ID=...         # file delivery (Oracle bucket)
TIGRIS_SECRET_ACCESS_KEY=...
STORAGE_ENDPOINT=...
STORAGE_BUCKET=...
STORAGE_REGION=...
GHOSTY_SANDBOX_READ=/data/repo   # lets conversations read the linked project skills
```

What `run.sh` does:

```bash
sudo ./update-skills.sh
docker rm -f gl
docker run -d --name gl --privileged --restart unless-stopped --env-file lite.env \
  -v "$PWD/data:/data" \
  -v "$PWD/ghosty-prompt-hooks:/usr/local/bin/ghosty-prompt-hooks:ro" \
  -v "$PWD/image.ts:/opt/robbie/image.ts:ro" \
  -p 127.0.0.1:3100:3000 \
  "$IMAGE" sh -c '(while :; do node --experimental-strip-types /opt/robbie/image.ts --http 4123; sleep 2; done) & exec ghosty-lite-start'
```

- `--privileged`: the launcher remounts `/proc` and gives each conversation its own uid.
- `127.0.0.1:3100` + instabox port, **not** `--network host`: the front skips the token for
  loopback clients, and with host networking the instabox proxy would look like one.
- The image MCP runs in the same container so `127.0.0.1:4123` (the app's `image` extension
  row) points at it.
- `robbie-skills.service` (systemd, enabled) runs `update-skills.sh` at each boot. Resuming from a pause doesn't
  run it. Run `sudo ./update-skills.sh` by hand after pushing a skill; it appears in the next conversation.

## 4. Publish and connect the app

```bash
instabox port publish robbie-agent 3100   # → https://3100-agqupf2nhgt5exp4trttq2fdme.instabox.tech
```

App `.env`:

```bash
ACP_WS_URL=wss://3100-agqupf2nhgt5exp4trttq2fdme.instabox.tech/acp
ACP_SECRET=<ACP_AGENT_TOKEN from lite.env>
AGENT_BOX_ID=m_agqupf2nhgt5exp4trttq2fdme
ACP_CWD=/data/work
INSTABOX_API_KEY=ibk_...          # machines:read + machines:write
ACP_IDLE_MS=600000                # the app sets the box's idle pause to this on every connect
```

With `INSTABOX_API_KEY` set, the app resumes the box before connecting (`ensureInstabox` in
`app/.server/acp.ts`).

Check: no token → `401` on `/acp`, `/message`, `/adjunto`; with the token, `initialize`
answers `ghosty-lite 1.51.0`.

## 5. Pausing

- The box pauses after 10 min idle (`instabox auto-suspend robbie-agent 10m`). Paused = memory and processes kept.
- An open dashboard Terminal tab probably counts as activity. Close it.
- Measured: a manual `instabox resume` took ~6 s. The first app conversation after a pause took ~33 s.
- After a **manual** `instabox suspend`, `exec` and `wake` fail; use `instabox resume`.
- The desktop is started only by the Computer tab or the computer-use MCP. Stop it with
  `pkill -u user -x xfce4-session; pkill -u user -x Xvnc`.

## 6. Updating

| Change | Do |
|---|---|
| New image | `docker pull …:<tag>` then `IMAGE=ghcr.io/frankismael/ghosty-lite:<tag> ./run.sh` |
| Env var | Edit `lite.env`, `./run.sh` |
| Prompt | Replace `data/agent/PROMPT.md` (keep `PROMPT.mode` = `replace`), `./run.sh`, new thread |
| Image MCP | Copy `mcp/image.ts` to `image.ts`, `./run.sh` |
| Project skill | Push to `main`, `sudo ./update-skills.sh` |

## Gotchas

- `instabox exec --stdin` caps input at 1 MB; send files with `instabox ssh <box> -- 'cat > file' < file`.
- Recreating the container keeps conversations because they live in `data/`. A container started without that mount keeps them inside itself, and `docker rm` deletes them.
- `localhost:3100` on the box is not loopback to the front (Docker's port mapping is in between), so `/message` answers 401 without the token and `say` prints nothing. Pass `-H "authorization: Bearer $ACP_AGENT_TOKEN"`.
- Not set up here (EasyBits had them): the `translate-skills.mjs` English descriptions.

## Cotizador de impresión 3D (`robbie-chat`)

Servicio del host, fuera del contenedor `gl`: `cotizador.service` corre
`print-agent/bin/servidor-cotizar.mjs` en `127.0.0.1:3200`, publicado en
`https://3200-<id-del-box>.instabox.tech`. Vive en `/data/workspace/cotizador/`
y usa Bambu Studio de `/data/home/bambu-studio`. El cliente es `server/cotizador.mjs`: usa
`ACP_CHAT_BOX_ID` y `ACP_CHAT_TOKEN`, no `INSTABOX_API_KEY`.

- Instalar o actualizar: copiar `bin/{build-model,cotizar,servidor-cotizar}.mjs`, `tarifas.json` y
  `deploy/` de `print-agent/` a `/data/workspace/cotizador/` y correr `deploy/instalar-cotizador.sh`.
  El instalador copia el token de `lite.env` a `cotizador.env`; si el token cambia, correrlo de nuevo.
- Registro: `journalctl -u cotizador`.
- Variables del servicio: `COTIZAR_TOKEN` (obligatoria), `COTIZAR_PORT` (3200), `COTIZAR_TARIFAS`
  (otra ruta de `tarifas.json`), `COTIZAR_PROCESS` y `COTIZAR_FILAMENT` (perfiles de Bambu Studio). Fuera de macOS: `BAMBU_STUDIO` y `BAMBU_PROFILES`.
  En la app, `COTIZAR_URL` sustituye la liga que se arma con `ACP_CHAT_BOX_ID`.
- El proxy de instabox corta las peticiones de más de 32 MB (se sube en partes) y las respuestas
  a los ~20 s (se responde un folio y se consulta después).
- Despublicar: `instabox port unpublish robbie-chat 3200`.
