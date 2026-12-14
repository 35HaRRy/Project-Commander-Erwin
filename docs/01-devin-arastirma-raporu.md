# Devin İnceleme Raporu — PC Erwin için

> Tarih: 2026-12-02 · Kapsam: kurulu Devin Desktop **1.141.2**, içinde gelen Devin CLI **3000.16.11**, `app.devin.ai/org/35harry` web organizasyonu, `docs.devin.ai` API dokümanı.
> Amaç: `PC Erwin.md`'deki SDLC orkestrasyon tarifine göre Devin'in mimarisini çıkarmak; neyi **kullanmalı**, neyi **kullanmamalı**, neyi **geliştirerek kullanmalı** sorularına cevap vermek.

**Kanıt etiketleri:** **[G]** Gözlem (dosya, binary, ekran, ağ trafiği) · **[D]** Satıcı dokümanı (pakette gelen `.mdx`/man sayfaları, docs.devin.ai) · **[Ç]** Çıkarım (gözlemden türetilmiş, doğrulanmamış).

---

## 0. Özet

1. **Devin tek bir uygulama değil, üç yüzeyli bir platform.** [G]
   - **Devin Cloud:** Her session bir VM'de çalışır (varsayılan Ubuntu, Windows platform child'ı da var). Shell, tarayıcı ve VS Code server barındırır. Web arayüzü `app.devin.ai`.
   - **Devin CLI (iç adı "chisel"):** Rust ile yazılmış yerel ajan. ACP (Agent Client Protocol) sunucusu olarak çalışır ve arka plan daemon'ı vardır.
   - **Devin Desktop:** Windsurf'ün (Exafunction/Codeium) VS Code fork'u, Devin adıyla yeniden paketlenmiş. Yerel ajana, bulut ajana, SSH/WSL'deki ajana ve üçüncü parti ACP ajanlarına (Claude Code, Codex, OpenCode) bağlanan bir **ACP istemcisi**.
2. Devin, PC Erwin'in tarif ettiği sistemin **kapalı ve ticari bir benzeri**: Bots ≈ lead agent, Automations ≈ tetikleyici + workflow, child sessions ≈ subagent fan-out, Review/Autoapprover ≈ bağımsız review, Blueprints ≈ sandbox hazırlığı, Skills/Rules/Hooks/Plugins ≈ procedural memory, Analytics ≈ metrikler.
3. **Ana öneri:** Devin'i PC Erwin'in **orkestratörü olarak kullanma**. Temporal'ın tek doğruluk kaynağı olması kararıyla çelişir. Devin'in **açık formatlarını ve tasarım desenlerini al**: ACP, `AGENTS.md`, `SKILL.md`, Claude Code uyumlu hooks, plugin manifesti, OTel olay şeması, `environment.yaml` blueprint, izin motoru, playbook faz/verification yapısı. Devin Cloud'u en fazla **faz 2'de, VM ve tarayıcı gerektiren işler için API üzerinden çağrılan opsiyonel bir worker** olarak düşün.
4. En değerli tek keşif **ACP**. Claude Code (`claude-agent-acp`), Codex (`codex-acp`), OpenCode ve Devin CLI aynı protokolü konuşuyor. PC Erwin'in "Claude Code / Codex / OpenCode headless" adaptörlerini tek bir ACP adaptörüne indirgemek mümkün.

---

## 1. Yöntem ve kaynaklar

| Kaynak | Ne çıkarıldı | Tür |
|---|---|---|
| `C:\Users\35.HaRRy\AppData\Local\Programs\Devin` kurulum dizini | `package.json`, `product.json`, extension'lar, binary'ler | [G] |
| REA MCP (reverse engineering) | Electron fuse'ları, Go ve Rust binary kimliği, masaüstü uygulama envanteri (Ek A) | [G] |
| `extensions/windsurf/dist/acp/AGENTS.md` | Pakete sızmış dahili mimari notu: ACP connector'ları, uzak host makinesi, `cognition.ai/*` capability'leri | [G] |
| `extensions/windsurf/devin/share/devin/docs/*.mdx` + 206 man sayfası | CLI, subagent, sandbox, permissions, hooks, skills, rules, plugins, OTel, enterprise, changelog | [D] |
| `app.devin.ai/org/35harry` (tarayıcı, salt okunur gezinti) | Bots, Automations (oluşturma formu kaydedilmeden açıldı), Review, Wiki, Security, Customize, Settings, Analytics, bir parent session | [G] |
| Ağ trafiği yakalama (session ve automations sayfaları) | Web API uç noktaları ve altyapı | [G] |
| `docs.devin.ai` (web-fetch) | API v3 kimlik doğrulama, RBAC, endpoint listesi | [D] (session şemaları kısmen doğrulanamadı, bkz. §9) |

Hiçbir ayar değiştirilmedi, hiçbir automation, bot veya session oluşturulmadı.

---

## 2. Mimari

### 2.1 Büyük resim

```mermaid
flowchart LR
  subgraph Local["Kullanıcı makinesi"]
    D["Devin Desktop<br/>(VS Code fork, Electron)"]
    CLI["devin CLI / 'chisel'<br/>(Rust)"]
    DAE["devin daemon<br/>(paylaşılan arka plan süreci)"]
    LS["language_server<br/>(Go, Cascade/Windsurf)"]
    TP["3. parti ACP ajanları<br/>claude-agent-acp, codex-acp, OpenCode"]
  end
  subgraph Remote["SSH / WSL host"]
    AH["acp-host (detached)<br/>ajan süreçleri + session log + replay"]
  end
  subgraph Cloud["Devin Cloud"]
    PX["Cloud ACP proxy<br/>(WebSocket)"]
    API["app.devin.ai/api/* (REST)<br/>api.devin.ai/v3 (public)"]
    VM["Session VM<br/>shell + browser + VS Code server<br/>(*.ide.devinapps.com)"]
    S3["S3 (editor_files, loglar)"]
  end
  D -- "ACP stdio" --> CLI
  CLI --- DAE
  D -- "ACP stdio" --> TP
  D -- "exec server üzerinden ACP" --> AH
  D -- "ACP WebSocket" --> PX
  CLI -- "devin --cloud / acp --cloud" --> PX
  D --- LS
  PX --- API --- VM
  API --- S3
```

### 2.2 Devin Desktop (Electron / VS Code fork) [G]

- `package.json`: `name: "Devin"`, `version: 1.141.2`, `author: Exafunction, Inc.`, `repository: microsoft/vscode`, Node `24.22.1`. Build script'lerinde `windsurf`, `exa`, `cascade`, `windsurf_acp` adları geçiyor. Devin Desktop, Windsurf IDE'nin yeniden markalanmış hali.
- Dikkat çeken bağımlılıklar: `@anthropic-ai/sandbox-runtime`, `@anthropic-ai/sdk`, `@github/copilot-sdk`, `@connectrpc/connect` + `@bufbuild/protobuf` (language server ile protobuf/Connect RPC), `playwright-core`, `node-pty`, `@devcontainers/cli`, `unleash-client` (feature flag), `@datadog/browser-rum`. Dev bağımlılığında `@anthropic-ai/claude-agent-sdk` var.
- Protobuf sözleşmeleri (build script'inden): `language_server.proto`, `api_server.proto`, `cascade_plugins.proto`, `seat_management.proto`, `extension_server.proto`, `auth.proto`, `product_analytics.proto`.
- Gömülü binary'ler:
  - `language_server_windows_x64.exe`: **Go 1.27.3**, ~115 MB. Windsurf/Cascade dil sunucusu (REA `ev_9d0f60ed…`).
  - `devin.exe`: **Rust**, ~265 MB. Devin CLI / chisel (REA `ev_da8cff3c…`; rustc commit yolu bulundu, cargo-auditable metadata yok).
  - `devin-telemetry.exe` ve `fd.exe`.
- Extension'lar: `windsurf` (ana; görünen adı "Devin", `activationEvents: ["*"]`, proposed API'ler `windsurfAcp`, `windsurfAuth`, `resolvers`), `windsurf-auth`, `windsurf-remote-devin`, `windsurf-remote-openssh`, `windsurf-remote-wsl`, `windsurf-dev-containers`.
- Workbench servisleri (minified bundle'daki adlar): `agentHostService`, `agentHostConnectionsService`, `agentHostTerminalService`, `windsurfCascadeService`, `windsurfWorkbenchModeService`, `desktopShell`. "Agent mode"da Devin web uygulaması IDE'nin içine monte ediliyor (`desktopShell`).
- Electron fuse'ları (REA `ev_c5655b93…`): `RunAsNode` açık, `EnableNodeCliInspectArguments` açık, `EmbeddedAsarIntegrityValidation` kapalı, `OnlyLoadAppFromAsar` kapalı. Standart VS Code fork profili, sertleştirilmemiş.

### 2.3 ACP: ajan bağlantı katmanı [G]

Pakette gelen dahili `AGENTS.md`, Desktop'un ajanlarla nasıl konuştuğunu ayrıntılı anlatıyor:

- **Connector = (ajan, konum).** Konum kapalı bir union: `local` (alt süreç), `cloud` (WebSocket), `RemoteHost = ssh{alias} | wsl{distro}`.
- **Uzak host:** Her uzak makinede tek bir detached `acp-host` süreci çalışır. Ajan süreçlerinin, session loglarının, tur durumunun ve bekleyen izin isteklerinin sahibi odur. Bağlantı koptuğunda yeniden bağlanan istemciye olayları **tekrar oynatır (replay)**.
- **Durum makinesi:** `hostMachine.ts` saf bir reducer: `(Host, Event) -> [Host, Effect[]]`. Durumlar kapalı union: `off | connecting | failed | paused | up`. Epoch ve sıra numaraları bayat async sonuçları etkisiz kılar. Retry backoff, deneme üst sınırı ve "kullanıcı bekliyor" bilgisi reducer'da. Yan etkiler ayrı bir "imperative shell"de çalışır.
- **Sürüm şeffaflığı:** Host, ajanın protokol sürümünü kaydeder ve `session/update` bildirimlerini o sürümle tekrar oynatır.
- **Özel capability'ler (`cognition.ai/*`), seçmeler:** `subagentSupport`, `subagentControl` (foreground/background/cancel), `revert` (`listSteps`, `preview`, `execute`, `forkFromStep`), `externalHistorySkeleton`/`tailReplay` (sınırlı session yükleme ve sayfalama), `mcp` (sunucu ve tool aç/kapat), `plugins`, `requestDiagnostics` (edit öncesi lint snapshot'ı, `Stop`'ta lint çekme), `cloudHandoff`, `browserPreview`, `toolCallQuestions`, `elicitation.form`, `loadStats`.
- **Üçüncü parti ajanlar:** `codex-acp` ve `claude-agent-acp`, `terminal_output` capability'si ile komut çıktısını gönderiyor. ACP registry şeması: `https://cdn.agentclientprotocol.com/registry/v1/latest/registry.schema.json`.
- **Desen:** Desktop yalnız istemci. Ajan durumu yerelde daemon/`acp-host`'ta, bulutta Devin Cloud'da tutuluyor. Bu, PC Erwin'deki "T3 Code kokpit, durum başka yerde" ayrımının aynısı.

### 2.4 Devin CLI ("chisel") [D]+[G]

| Özellik | Ayrıntı |
|---|---|
| Süreç modeli | `--process-model daemon\|in-process`. Daemon tüm `devin`/ACP istemcilerince paylaşılır; istemci kapansa da session sürer; birden çok istemci aynı session'a katılabilir; son istemciden ~10 dk sonra kendini kapatır. |
| Ajan tipleri | `devin acp --agent-type summarizer\|review\|codemap`. `review`: salt okunur + shell, diff inceler. |
| İzin modları | `normal`, `accept-edits`, `smart` (hızlı bir model güvenli bulduğunu otomatik çalıştırır), `dangerous`/bypass, `autonomous` (yalnız `--sandbox` ile). |
| Sandbox | macOS seatbelt, Linux bwrap + seccomp. **Windows'ta yok, fail-closed:** CLI başlamayı reddeder. Ağ filtreleme loopback proxy ile yapılıyor, satıcıya göre "unstable". |
| İzin motoru | `deny > ask > allow > prompt`. Kapsamlar: `Read(glob)`, `Write(glob)`, `Exec(prefix)`, `Fetch(url-pattern)`, tool adı, MCP tool. Organizasyon kuralları en yüksek önceliğe sahip. Smart mode şunları **asla** otomatik onaylamaz: paket kurulumu, mutasyon yapan git, `rm`, `sudo`, bulut CLI'larında yıkıcı işlemler, `.env`, anahtar materyali, ajanın kendi config'i. |
| Hooks | `PreToolUse`, `PostToolUse`, `PermissionRequest`, `UserPromptSubmit`, `Stop`, `PreCompact`/`PostCompact`/`PostCompaction`, `SessionStart`, `SessionEnd`, `ContextInput`. Exit code `2` engeller. `updatedInput` ile girdi yeniden yazılabilir. **`.claude/settings.json` hook'larını doğrudan okur.** |
| Rules / Skills / Subagents | `AGENTS.md`, `CLAUDE.md`, `.cursor/rules`, `.windsurf/rules`, `.devin/rules/*.md` (trigger frontmatter), `SKILL.md` (`allowed-tools`, `permissions`, `model`, `subagent: true`, `triggers: [user, model]`). Özel subagent: `agents/<name>.md` (`model`, `allowed-tools`, `max-nesting`). |
| Subagent profilleri | `subagent_explore`: salt okunur, router modeli. `subagent_general`: yazabilir, **ebeveynin modelini miras alır**. Arka plandaki subagent onaylanmamış tool'ları otomatik reddeder. Kesinti subagent'ı öldürmez, park eder. |
| Plan / review | Plan modu planı dosyaya yazar; `megaplan` anahtar kelimesi en az bir netleştirme sorusunu zorunlu kılar. **`/loop` her review'ı taze, salt okunur bir subagent'ta çalıştırır.** |
| Geri alma | `/steps` ile adıma revert veya o adımdan fork. Soru cevapları da adım sayılır. |
| Steering | Çalışma sırasında yazılan mesaj bir sonraki adımda okunur; `Ctrl+Enter` ile kuyruğa alınır. |
| Bulut köprüsü | `devin --cloud`, `/handoff` (yerelden buluta veya PR branch'ini geri yerele), `devin ssh`, `devin forward`. `devin cloud drs …`: blueprint, sandbox, build ve secret yönetimi. |
| Outposts | `devin worker start --concurrency N`: bulut session'ları **kendi makinende** koşturan self-hosted worker. |
| Model | `--model`, `--refusal-fallback` (sağlayıcı politika reddinde sıradaki modele geçer), Adaptive router, Fusion (öncü model + ucuz yardımcı). |
| Gözlemlenebilirlik | OTel/OTLP export: `session_start`, `user_prompt`, `api_request`, `tool_decision`, `tool_result`, `assistant_response`, `compaction`, `api_error`, `session_end`. Metrikler: token, satır, commit, PR, aktif süre. Korelasyon `session.id`, `prompt.id`, `tool_use_id` ile. |
| Uyumluluk | Claude, Cursor, Windsurf, Copilot, Codex, Kiro, OpenCode ve Zed config'lerini okur (`read_config_from`). |

### 2.5 Devin Cloud [G] (web gezinti + ağ trafiği)

**Altyapı**

- REST: `app.devin.ai/api/*`. Örnekler: `sessions/{id}`, `sessions/{id}/prs`, `events/{id}/skeleton?key_space=event_ts&partial_pages=…`, `mcp/servers`, `user-managed-plugins`, `outpost-pools`, `organizations/{id}/platforms`, `selectable-security-profiles`, `toggleable-agent-versions`, `internal-model-catalog`, `billing/quota/usage`, `automations/lead-templates`.
- Transcript, `event_ts` anahtar uzayında sayfalanan bir **olay akışı** olarak okunuyor. Session geçmişi olay tabanlı tutuluyor [Ç].
- Her session'ın VS Code server'ı `*.ide.devinapps.com/ide.html?workspacePath=/home/ubuntu/repos` adresinde. Editör dosyaları S3'te (`devin-prod-logs`).
- Gözlem altyapısı Datadog RUM. Public API `api.devin.ai/v3`.

**Session yapısı**

- **Parent/child:** "Setting up Devin's environment" adlı parent session, 9 child session'ı (her repo için bir tane) başlattı ve "Waiting for remaining child sessions" diyerek onları bekledi. Child'lar blueprint önerdi, parent onay toplayıp hepsini kaydetti ve snapshot build'lerini başlattı.
- **Blueprint (`environment.yaml`):** Üç bölüm var:
  - `initialize`: tek seferlik sistem kurulumu, adlandırılmış adımlar.
  - `maintenance`: her build'de bağımlılık kurulumu; sonuç session başında ajana verilir.
  - `knowledge`: `test`, `lint`, `run`, `notes` gibi adlandırılmış komutlar.
  
  Child, öneriyi **doğrulama kanıtıyla** sunuyor (ör. "pytest 330 passed, ruff clean"). Repo başına "Configured" veya "Last build failed" durumu ve "partial build" bildirimi var.

**Bots:** "Give a Bot an outcome to own. It plans the work, starts sessions and keeps going until it's done." Şablonlar: Product Engineer, QA Engineer, CI Doctor, PR Shepherd, Code Reaper, Migration Engineer, Technical Writer, **Devin Coach** ("Devin'in nerede takıldığını bulur"), Compliance Engineer, Software Factory ve diğerleri. Org'unda "Software Factory" botu repo kurulumunu yaptı, uygulamayı test etti ve 2 bug buldu.

**Automations (oluşturma formu)**

- **Tetikleyiciler:**
  - GitHub: Issue comment, Issue, Pull request, PR review, PR review comment, Check run, Push.
  - Schedule, Slack, Webhook, Security scan, Snapshot build, Security threat.
- **Preflight check:** opsiyonel ön kontrol.
- **Agent type:** Start new session, Message existing session, Auto-triage, Assistant, Code scan, Threat scan.
- **Kimlik ve araçlar:** Run-as kimliği (service user), agent mode, MCP seçimi.
- **Bildirim:** in-app, başarısızlıkta.
- **Gelişmiş:** child session'ları onaysız başlatma izni, private session, **network policy** (domain allowlist), makine veya outpost seçimi, metadata.
- **Limitler:** session başına harcama limiti, **rate limit** (kayan pencere), **queueing**, **batching** (oluşturulduktan sonra değiştirilemez).
- Hazır şablonlar: Fix CI Failures, `/devin` Issue Fix, Weekly Dependency Update, Stale PR Cleanup, Catch bugs in merged PRs, Secret Scanner, OWASP hardening, Sprint Progress Report, Backlog Cleanup…

**Review**

- Otomatik PR analizi, CI commit status, effort seviyesi, `**/REVIEW.md` bağlamı.
- **Custom reviewers:** kurala uyan PR'larda çalışır.
- **Autoapprover:** `**/APPROVAL_POLICY.md` okur, shadow mode var, **asla merge etmez**, onayı tek bir approving review sayılır.
- "Automatically fix Devin Review findings": bulguları düzelt, doğrula veya eskale et.

**Customize:** Plugins (marketplace'te 94 plugin), Skills, MCPs, Hooks, Rules, Memory (kişisel `MEMORY.md` drive), Cloud Setup.
- **Knowledge özelliği skills'e taşınmış.** Repo başına otomatik oluşturulmuş "index (v3.1)" var.
- **System Skills:** `plan`, `implement`, `review`, `triage`, `bug-catcher`, `architecture-diagram`, `automation-discovery`, `checkmarx-sast-resolution` (bkz. §2.6).

**Session ayarları**

- Native deployments, Memory, Computer use, **Local Hands** (bulut ajanının kullanıcı makinesinde tool çalıştırması, her çağrı onaylı), SSH.
- Default agent ve platform, özel slash komutları.
- **Batch limit** (1–500 session), **mesaj başına kullanım limiti ($)**.
- PR ayarları: prompt'u PR'a koy, CI follow-up, `@Devin` zorunluluğu, yorum kısıtı, reviewer ekle, PR yazarı.
- **Security profiles:** yeniden kullanılabilir kısıtlar ve build VM ağ politikası.

**Analytics:** session sayısı, $/session, PR created/merged, merge oranı, **$/merged PR**, Review'da "bugs caught" ve "cost per analysis", kullanıcı leaderboard'u, skill kullanımı.

**Faturalama (senin hesabın):** Max planı $200/ay, haftalık kota ve on-demand bakiye. Kota bitince session'lar duraklıyor.

**Public API v3 [D]**

- Service user (`cog_` anahtarları, RBAC rolleri) ve PAT. Service user, `create_as_user_id` ile kullanıcı adına session açabilir.
- Session: oluştur, getir, listele, mesaj gönder (askıdaki session'ı uyandırır), sonlandır, arşivle, etiketler, ekler.
- Diğer kaynaklar: knowledge, playbooks (`@playbook:{id}`), secrets, automations, schedules, tüketim (session/kullanıcı/gün) ve `max_acu_limit`.

### 2.6 Cognition'ın kendi SDLC playbook'ları (System Skills) [G]

`plan`, `implement` ve `review` skill'leri aynı iskeleti kullanıyor. Bu iskelet PC Erwin'deki planner, implementer ve reviewer rolleri için hazır bir şablon:

- `<phase name=… id=…>` blokları, her fazın sonunda `<verification>` kontrol listesi.
- **implement:** Disambiguation → Implementation → Iteration.
  - Netleştirme: ticket, yorumlar ve ekler okunur; wiki'ye sorulur (`ask_wiki_question`); geçmiş ticket ve PR'lara bakılır.
  - "Kritik belirsizlik varsa kısa soru sor ve dur; yoksa kullanıcının ne isteyeceğini simüle et, tercih için bloklama."
  - Uygulama: LSP ile tip ve imza doğrulaması, lint ve test, ticket durumunu "For Review" yap.
  - Yineleme: kendi diff'ini self-review et, CI'ı bekle.
- **review:** Context → Code Review → Feedback.
  - Kontroller: gereksinim karşılama, bug, güvenlik, standart uyumu.
  - Önem dereceleri **Blocker / Major / Minor / Nitpick**. Sonuç Approve, Request Changes veya Needs Discussion. Bulgular ticket'a ve PR'a yazılır.
- **plan:** Context Gathering → Research → Summary.
  - Çıktı başlıkları: mevcut kod, etkilenen dosyalar, sistem özeti, edge case'ler, önerilen yaklaşım.
  - Plan ticket'a yorum olarak eklenir.
- Ticket durumu MCP ile güncelleniyor (Linear). PC Erwin'de bunu Jira yapar; durum Temporal'dan tek yönlü yansıtılır.

---

## 3. PC Erwin kararlarıyla eşleştirme

| PC Erwin bileşeni / kararı | Devin karşılığı | Karar |
|---|---|---|
| Temporal: tek orkestratör ve durumun tek kaynağı | Devin Cloud backend, Automations, Bots | **Kullanma.** Durum Devin'in veritabanında kalır, append-only log'u sen yazamazsın. |
| Jira: iş kaynağı | Linear/Jira MCP, GitHub/Slack tetikleyicileri | **Fikir al.** Tetikleyici ve ticket durum desenleri faydalı. |
| n8n: kenar entegrasyonları | Automations tetikleyicileri, Slack, bildirimler | **Fikir al.** Tetikleyici listesi ve preflight kavramı. |
| Claude Code / Codex / OpenCode headless | ACP: `claude-agent-acp`, `codex-acp`, OpenCode, `devin acp` | **Kullan.** ACP'yi ortak adaptör protokolü yap. |
| T3 Code kokpit | Devin Desktop, daemon, `acp-host` replay | **Geliştirerek kullan.** Desktop'u bağımlılık yapma; "daemon + çok istemci + replay" desenini al. |
| JEV karar noktaları, kural tablosu | Smart mode, Adaptive/subagent router | **Kullanma** (opak). Deterministik tablo ve kendi eval'in kalsın. |
| Native vs subagent kararı | `subagent_explore` / `subagent_general`, `max-nesting`, background otomatik red | **Geliştirerek kullan.** Profil alanlarını rol şemasına al; fan-out Temporal child workflow kalsın. |
| LLM routing tablosu | `--model`, refusal fallback, Fusion, `agent.subagent_model` | **Fikir al.** Refusal fallback'i routing tablosuna ekle. |
| Bütçe (story tavanı, rezervasyon) | `max_acu_limit`, session başına harcama limiti, mesaj limiti, batch limit | **Geliştirerek kullan.** Devin'de tavan var, rezervasyon modeli yok. |
| Bağımsız review, farklı sağlayıcı | Devin Review, custom reviewers, `/loop` taze salt okunur subagent | **Geliştirerek kullan.** Severity taksonomisini ve `REVIEW.md`'yi al. Zorunlu reviewer başka sağlayıcı olsun. |
| İnsan onayıyla merge | Autoapprover (asla merge etmez, shadow mode) | **Kullanma** (otomatik onay), en fazla **shadow mode**'da sinyal olarak. |
| Hafıza: git'te `memory/*.md` + konsolidasyon | Knowledge→skills, kişisel `MEMORY.md` drive, repo index | **Kullanma** (kapalı depo). Format fikri al. |
| Procedural: skill + kural md | `SKILL.md`, `AGENTS.md`, `.devin/rules`, plugins | **Kullan.** Aynı açık formatlar, araçlar arası taşınabilir. |
| Hooks ile yıkıcı komut engeli | Claude uyumlu hooks, exit 2, `updatedInput` | **Kullan** (format). Plugin hook'larına güvenme; Devin de "fail open" diyor. |
| Sandbox, ağ izin listesi | `--sandbox` (Win'de yok), security profiles, network policy | **Geliştirerek kullan.** Docker/WSL/devcontainer ile kendin uygula; allowlist ve fail-closed ilkesini al. |
| Worktree/sandbox yaşam döngüsü | Blueprint (`initialize`/`maintenance`/`knowledge`), snapshot | **Geliştirerek kullan.** `environment.yaml` bu üç bölümle. |
| Append-only olay günlüğü | OTel olayları, `event_ts` olay akışı | **Kullan** (şema). OTel olay adları ve korelasyon ID'leri. |
| Dashboard ve metrikler | Analytics ($/merged PR, merge oranı, bugs caught), session durum etiketleri | **Fikir al.** Metrik setine ekle. |
| Yeni task açma (`disengaged`) | Bots'un kendi iş üretmesi, automation suggestions | **Geliştirerek kullan.** "Öneri → insan onayı" kapısı sende zaten var. |
| Kill switch | Org ayarları, daemon stop, Unleash kill switch'leri | **Fikir al.** Feature flag tabanlı kill switch. |
| Post-merge retro ve hafıza önerileri | Devin Coach botu, automation-discovery skill | **Fikir al.** Retro'yu "ajan nerede takıldı" analizine genişlet. |

---

## 4. Kullanılması faydalı olanlar

1. **ACP'yi harness adaptör protokolü yap.**
   - Neden: Claude Code, Codex, OpenCode ve Devin CLI aynı protokolü konuşuyor.
   - Kazanç: Temporal activity'si tek bir "ACP client" olur. `session/new`, `session/prompt` ve `session/update` akışını event log'a yazar.
   - Özellikler: İzin istekleri (`session/request_permission`) Temporal signal'ı ile insana gider. `terminal_output`, revert ve subagent kontrolü opsiyonel capability olarak eklenir.
   - Sonuç: Sağlayıcı değiştirmek konfigürasyon işine iner.
2. **Açık formatlar.**
   - `AGENTS.md` (kısa, skill'lere yönlendirir), `SKILL.md` (frontmatter: `allowed-tools`, `model`, `triggers`), `agents/<rol>.md` (`model`, `allowed-tools`, `max-nesting`).
   - Hooks için Claude Code formatı, plugin için `.claude-plugin/plugin.json` veya Agent Plugins 1.0.0.
   - Devin bunların hepsini okuyor. PC Erwin'in standart dosyaları her harness'ta aynen çalışır. Senin `docs/standards/*` kararınla birebir uyumlu.
3. **OTel olay şeması.**
   - Kullanılacak olaylar: `session_start`, `user_prompt`, `api_request` (token, cache, süre), `tool_decision`, `tool_result`, `compaction`, `api_error`, `session_end`.
   - Bu olaylara Jira key ve workflow id eklenirse PC Erwin'in "Correlation ID" ve "event diary" kararları hazır bir şemaya oturur.
   - Claude Code da OTel export ediyor. İki harness aynı kollektöre yazabilir.
4. **Playbook faz ve verification iskeleti** (§2.6). Planner, implementer ve reviewer skill'lerini bu iskeletle yaz.
   - Netleştirme kuralı senin "Netlik kapısı / grilling" adımınla aynı: "kritik belirsizlikte sor ve dur, yoksa varsay".
   - Review severity taksonomisi (Blocker/Major/Minor/Nitpick) metriklerdeki "reviewer bulguları (önem derecesine göre)" alanına doğrudan oturur.
5. **İzin motoru semantiği.**
   - `deny > ask > allow`, kapsam eşleyicileri (`Read`, `Write`, `Exec`, `Fetch`, MCP), "organizasyon kuralı her şeyi ezer".
   - Smart mode'un "asla otomatik onaylanmaz" listesi senin güvenlik kararlarının (paket kurulumu insan onayı, yıkıcı komut, secret) neredeyse aynısı. Hook'larda ve sandbox politikasında bu listeyi kullan.
6. **"Taze, salt okunur review subagent'ı" deseni (`/loop`).** "Ajan yaptığı işi başka bir ajana sıfır bir session'da kontrol ettir" kararının doğrulanmış bir uygulaması.

## 5. Kullanılmaması gerekenler

1. **Devin Cloud'u orkestratör veya durum kaynağı yapmak.** Temporal'ı tek kaynak yapma kararınla çelişir. Session ve olay geçmişi Devin'in veritabanında kalır. Append-only log'u programatik olarak sen yazamazsın.
2. **Bots'u lead agent yapmak.** Bots, LLM'in planlayıp session başlattığı bir döngü. Senin kararın "merkezde LLM değil, deterministik workflow".
3. **Devin Knowledge/Memory'yi hafıza deposu yapmak.** Git'te versiyonlanmıyor, konsolidasyon ve çelişki PR'ı akışın uygulanamaz. Taşınamaz ("Own the memory").
4. **Adaptive router, subagent router ve Smart mode'u karar mekanizması yapmak.** Opak; hangi modelin seçildiği bile UI'da etiketlenmiyor ([D] subagents.mdx). Görev başına maliyet ölçümünü ve kendi eval tablonu bozar. Smart mode bir LLM'in güvenlik yargısı; güvenlik sınırı olamaz.
5. **Autoapprover'ı onay kapısı yapmak.** "Merge yalnız insan onayıyla" kararına aykırı. En fazla shadow mode'da, "insan kuyruğunu önceliklendirme" sinyali olarak.
6. **Windows'ta Devin CLI sandbox'ına güvenmek.** Windows'ta desteklenmiyor ve fail-closed çalışıyor. Ağ filtresi satıcıya göre de "unstable". Sandbox'ı Docker, WSL2 veya devcontainer ile sen kur.
7. **Plugin hook'larını güvenlik bariyeri saymak.** Devin dokümanı açıkça "best effort, fail open" diyor. Kritik guardrail'ler harness dışında olmalı: Temporal activity'si ve sandbox.
8. **Devin Desktop'u kokpit bağımlılığı yapmak.** Windsurf fork'u, kapalı, ağır (~230 MB Electron, ~265 MB Rust CLI, ~115 MB Go LS). Güncellemeleri senin kontrolünde değil. T3 Code kararın kalsın.
9. **ACU, haftalık kota ve kredi modelini bütçe birimi yapmak.** Senin birimin "API eşdeğeri maliyet". Devin'i kullanırsan maliyetini ayrı bir sağlayıcı satırı olarak çevir.
10. **Native deployments ve Local Hands.** Deploy politikan (`deploy` etiketi ve insan onayı) ve "ajan production secret'larını görmez" kuralınla çakışır.

## 6. Geliştirerek kullanılabilecekler

| Devin özelliği | PC Erwin'deki gelişmiş hali |
|---|---|
| **Automations formu** (tetikleyici, preflight, run-as, agent mode, MCP, network policy, makine, harcama limiti, rate limit, queueing, batching) | Temporal workflow tanım şeması (`workflow.yaml`). Devin'in alanlarına ekle: idempotency anahtarı (Jira key + adım), hiyerarşik bütçe rezervasyonu, 3 tur sınırı, eskalasyon hedefi, kill switch grubu. Batching'in sonradan değiştirilememesi gibi kısıtları baştan tasarla. |
| **Parent/child sessions** (onay toplayan parent) | Temporal parent + child workflow. Her child'ın kendi bütçe rezervasyonu ve heartbeat'i olur. Parent "onay topla" adımını signal ile bekler. Devin'deki "Waiting for remaining child sessions" senin dashboard'unda takılı workflow metriğine dönüşür. |
| **Blueprint `environment.yaml`** | Repo başına `environment.yaml` (`initialize`, `maintenance`, `knowledge`). Ek olarak: build doğrulaması bir Temporal activity'si olur ve çıktısı kanıtlı kaydedilir (test sayıları). `knowledge` bölümü procedural memory'ye bağlanır. Snapshot Docker image olarak tutulur. Başarısız build bir `disengaged` task'ı üretir. |
| **Devin Review + custom reviewers** | Reviewer, implementer'dan farklı sağlayıcıda çalışır (ACP üzerinden Codex veya OpenCode). Repo politikası `REVIEW.md` ve `APPROVAL_POLICY.md`. Severity taksonomisi metriklere yazılır. Custom reviewer'lar glob kurallarıyla seçilir (frontend değişikliğinde `modern-web-guidance`). Shadow mode ile yeni reviewer'ları canlıya almadan ölçersin. |
| **Bots ("outcome sahibi")** | Epic seviyesinde "goal workflow". Hedefe göre ticket önerir; öneriler "Awaiting human approval" ve `disengaged` etiketiyle açılır. Bot şablonları (CI Doctor, PR Shepherd, Code Reaper, Technical Writer) faz 2 için hazır bir backlog. |
| **Devin Coach botu + automation-discovery skill** | Retro adımını genişlet: event log'dan "ajan nerede takıldı, hangi tool reddedildi, hangi adım tekrarlandı" analizi. Çıktısı hafıza önerisi veya yeni skill önerisi. |
| **Session durum etiketleri** (Needs you, Working, Unread, Open, Idle, Done) | İnsan kuyruğu dashboard'unun durum sözlüğü. "Needs you" senin en önemli metriğin olan onay bekleyen işlerin karşılığı. |
| **Analytics** ($/merged PR, merge oranı, bugs caught, cost per analysis) | Metrik setine ekle. Rol skor tablosunun "görev başına maliyet" ölçüsünü **merged PR başına maliyete** genişlet. |
| **Revert / fork from step** | Temporal'da adım bazlı checkpoint ve "şu adımdan yeniden dene". Worktree'de adım başına commit veya stash ile ucuzca uygulanır. |
| **Daemon + `acp-host` replay** | T3 Code'un arkasında bir "agent host" süreci. Kokpit kapansa da ajan sürer, yeniden bağlanınca olaylar log'dan tekrar oynatılır. `hostMachine` reducer deseni (saf reducer + effect shell + epoch) bağlantı yönetimi için hazır bir tasarım. |
| **Refusal fallback** | Routing tablosuna "politika reddi → farklı sağlayıcıya geç" kuralı. Hata sınıfına "kalıcı değil, sağlayıcıya özgü" kategorisi eklenir. |
| **Steering vs queue** | Kokpitten gelen insan mesajı ya "bir sonraki adımda oku" (Temporal signal, iş kesilmez) ya da "tur bitince" olarak gider. Kesinti subagent'ı öldürmez, park eder. |
| **Devin Cloud API v3** | Faz 2'de opsiyonel "cloud worker" adaptörü. VM, tarayıcı, E2E veya uzun süreli işler için. Session `tags`'e Jira key yazılır. `max_acu_limit` görev bütçesinden türetilir. Sonuç PR'ı yine senin review ve insan kapından geçer. |

---

## 7. Artılar ve eksiler

### Artılar

- **Gerçek uçtan uca ürün:** tetikleyici, VM, PR, review, analytics ve faturalama bir arada. Org'unda 9 repo için blueprint'i child session'larla ve kanıtlı doğrulamayla tek seferde kurdu [G].
- **Açık standartlara yatırım:** ACP, `AGENTS.md`, `SKILL.md`, Claude uyumlu hooks ve plugin'ler, MCP registry, OTel. Taşınabilirlik yüksek.
- **Olgun güvenlik semantiği:** deny-öncelikli izinler, org politikasının en üstte olması, fail-closed sandbox, network policy, security profiles, run-as service user ve RBAC.
- **İyi ayrıştırılmış istemci/ajan mimarisi:** daemon, `acp-host` replay, saf reducer durum makinesi, capability negotiation.
- **Maliyet farkındalığı:** subagent profilleri, Fusion, router, harcama limitleri, batch limit, $/PR metrikleri.
- **Hazır playbook'lar ve 94 plugin'lik marketplace.**

### Eksiler

- **Kapalı ve dikey entegre:** Durum, hafıza ve routing Cognition'da. "Own the memory and the harness" ilkesiyle temelden çelişir.
- **Opaklık:** subagent modeli etiketlenmiyor, Adaptive/router seçimi kullanıcıya görünmüyor, Smart mode'un kararı bir LLM yargısı.
- **Windows zayıf:** CLI sandbox'ı yok. Senin ortamın Windows.
- **Kullanıma dayalı fiyatlama:** haftalık kota ve on-demand. Kota bitince session'lar duruyor. API eşdeğeri bütçe modelinle doğrudan karşılaştırılamıyor.
- **Hızlı değişim:** CLI sürümü 3000.x; Knowledge skills'e taşındı, workflow'lar skills'e taşındı, shell integration kaldırıldı. Üzerine inşa edilen entegrasyon kırılgan.
- **Hook'lar plugin'lerde fail-open.** Güvenlik için yeterli değil.
- **Desktop'un sertleştirilmemiş Electron profili** (RunAsNode açık, ASAR bütünlüğü kapalı): kurumsal güvenlikte not edilmesi gereken bir nokta [G].

---

## 8. PC Erwin tasarımına önerilen somut değişiklikler

1. "Claude Code / Codex / OpenCode headless" maddesini şöyle güncelle: **"Ajanlar ACP üzerinden sürülür; adaptör tek."**
2. Event log şemasını OTel olay adları ve `prompt.id` / `tool_use_id` korelasyonu üzerine kur. Jira key ve workflow id'yi her kayda ekle.
3. Standart dosyalara ekle: `REVIEW.md` (reviewer bağlamı), `APPROVAL_POLICY.md` (otomatik onay olmasa da "neyin insana gitmesi zorunlu" listesi), repo başına `environment.yaml`.
4. Rol tanımlarına Devin subagent frontmatter alanlarını al: `model`, `allowed-tools`, `max-nesting`. Background'da onaylanmamış tool otomatik reddedilir.
5. Hata sınıflarına **politika reddi** ekle (geçici değil, kalıcı değil; sağlayıcı değiştir).
6. Metriklere **merged PR başına maliyet**, **merge oranı** ve **review'da yakalanan bug** ekle.
7. Güvenlik kararlarına Smart mode'un "asla otomatik onaylanmaz" listesini hook kuralı olarak ekle.

---

## 9. Bilinmeyenler ve sınırlar

- Devin Cloud'un iç orkestrasyonu (child session zamanlaması, retry, idempotency) dışarıdan görünmüyor. Olay tabanlı olduğu ağ trafiğinden çıkarıldı [Ç].
- API v3 session oluşturma şemasındaki alanlar (`snapshot_id`, idempotency, structured output) ve session durum enum değerleri **doğrulanmadı**. Okunacak sayfa: `docs.devin.ai/api-reference/v3/sessions/post-organizations-sessions.md`.
- Binary'ler decompile edilmedi; yalnızca kimlik ve metadata okundu. CLI davranışı satıcı dokümanından alındı [D]; bir kısmı changelog ile tutarlı.
- Automation formu açıldı ama kaydedilmedi. Preflight check'in tam semantiği okunmadı.
- Web uygulamasının frontend framework'ü ve backend dili belirlenmedi.

---

## Ek A — REA kanıt kayıtları

| Kanıt ID | Hedef | Sonuç |
|---|---|---|
| `ev_c5655b937937514e22558dca49de8bb2fbcec831333bdd2ce0f34396d44f563e` | `Devin.exe` fuse'ları | RunAsNode=on, NodeCliInspect=on, AsarIntegrity=off, OnlyLoadAppFromAsar=off |
| `ev_9d0f60eded732aec99855633e3ad8d6d4d635b062ac7cb432cd175686d4dd3b6` (parent `ev_b3ea1a46…`) | `language_server_windows_x64.exe` | Go 1.27.3, PE x86_64, 115.7 MB |
| `ev_da8cff3c81472e53ca284bc9cd09df0bc4133d980ddd410eb083d94a73dfd40e` (parent `ev_e7390cce…`) | `devin.exe` | Rust (rustc commit yolu), PE x86_64, 265.4 MB, cargo-auditable yok |
| `ev_95976e4987984d7e6f05b5130612b022d90e2b300204a066a60faf3d02169611` (parent `ev_2747866a…`) | Kurulum dizini | 8014 dosya; yalnız PSReadLine .NET DLL'leri tespit edildi, Electron ayrı doğrulandı |

## Ek B — Önemli dosya yolları

- `…\Devin\resources\app\package.json`, `product.json`
- `…\resources\app\extensions\windsurf\package.json` (komutlar, ayarlar, ACP ayarları)
- `…\extensions\windsurf\dist\acp\AGENTS.md` (ACP mimari notu)
- `…\extensions\windsurf\devin\share\devin\docs\` (CLI dokümanları; özellikle `subagents.mdx`, `sandbox.mdx`, `reference\permissions.mdx`, `extensibility\hooks\*.mdx`, `reference\otel.mdx`, `changelog\stable.mdx`)
- `…\extensions\windsurf\devin\share\man\man1\` (206 man sayfası)
