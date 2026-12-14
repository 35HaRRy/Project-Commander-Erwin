# PC Erwin Geliştirme Yol Haritası (Devin incelemesine göre)

> Dayanak: `PC Erwin\docs\PC Erwin.md` kararları (2026-11-30 / 12-01) ve `01-devin-arastirma-raporu.md`.
> İlke: **Önce tek görev, uçtan uca, tek ajanla dikey dilim.** Her faz bir öncekinin event log'u ve metrikleri üzerine kurulur. Devin'den alınanlar format ve desenlerdir; platform bağımlılığı alınmaz.

---

## Hedef mimari (faz 1 sonu)

```mermaid
flowchart TB
  J["Jira<br/>(Ready, disengaged yok)"] -->|webhook| N["n8n<br/>(yalnız kenar)"]
  N -->|"start(jiraKey)"| T["Temporal<br/>TaskWorkflow"]
  T -->|activity| R["Kural tablosu<br/>(triage / tier / mod)"]
  T -->|activity| WS["Worktree + sandbox<br/>(Docker/WSL, environment.yaml)"]
  T -->|activity: ACP client| A1["Implementer<br/>claude-agent-acp"]
  T -->|activity: ACP client| A2["Reviewer (farklı sağlayıcı)<br/>codex-acp / OpenCode"]
  T -->|activity| CI["CI (test, lint, güvenlik)"]
  T -->|signal bekler| H["İnsan onayı<br/>(n8n mesajı / T3 Code)"]
  T -->|append| L[("Postgres event log<br/>OTel olay şeması + jiraKey + workflowId")]
  T -->|tek yönlü yansıtma| J
  L --> M["Dashboard / metrikler"]
```

---

## Faz 0: Sözleşmeleri dondur (≈1 hafta)

**Amaç:** Kod yazmadan önce taşınabilir formatları ve olay şemasını sabitlemek.

| Çıktı | İçerik | Devin'den alınan |
|---|---|---|
| ADR-001 ACP adaptör protokolü | Ajanlar ACP ile sürülür; `initialize` → `session/new` → `session/prompt` → `session/update`; izin isteği Temporal signal'ına çevrilir | ACP connector modeli, `terminal_output` capability'si |
| ADR-002 Olay şeması | Olay adları: `session_start`, `user_prompt`, `api_request`, `tool_decision`, `tool_result`, `compaction`, `api_error`, `session_end`, ayrıca PC Erwin adım olayları (`step_started/completed/failed`, `approval_requested/granted/rejected`, `budget_reserved/released`, `memory_proposed`). Korelasyon: `jira_key`, `workflow_id`, `step`, `session_id`, `prompt_id`, `tool_use_id` | Devin CLI OTel olayları |
| `docs/standards/` | `workflow.md`, `coding.md`, `security.md` (mevcut karar) + **`REVIEW.md`**, **`APPROVAL_POLICY.md`** (insana gitmesi zorunlu değişiklikler) | Devin Review bağlam dosyaları |
| Rol tanım şablonu | `agents/<rol>.md` frontmatter: `model`, `allowed-tools`, `max-nesting`, `budget`, `stop_conditions`, `output_schema` | Devin custom subagent frontmatter'ı |
| Skill iskeleti | `<phase>` ve `<verification>` yapısında `plan`, `implement`, `review` skill'leri | Devin System Skills (§2.6) |
| İzin politikası | `deny > ask > allow`, `Read/Write/Exec/Fetch` kapsamları, "asla otomatik onaylanmaz" listesi | Devin permissions + Smart mode istisnaları |

**Çıkış kriteri:** Şema dosyaları repoda; hooks ve skill'ler Claude Code'da elle çalıştırıldığında beklenen olaylar üretiliyor.

---

## Faz 1: İskelet (≈2 hafta)

**Amaç:** Ajan olmadan, uçtan uca deterministik akış.

- Temporal `TaskWorkflow`: 11 adımın hepsi stub activity olarak tanımlı (intake → … → kapanış).
- Postgres append-only `events` tablosu. Yalnız kod yazar. Ajanlara yazma yetkisi yok.
- n8n: Jira webhook → `start(jiraKey)`. **Idempotency anahtarı Jira key.** Bildirim ve onay mesajları.
- Kural tablosu activity'si (triage/tier/mod). Kararları JEV eval verisi olarak loglar.
- Kill switch: Temporal'da tüm workflow'ları durduran tek komut. Feature flag ile adım bazında kapatma.
- Hata sınıfları: geçici (artan beklemeyle retry), deterministik (3 tur), kalıcı (insan). **Politika reddi** ayrı sınıf.

**Çıkış kriteri:** Sahte bir Jira task'ı Ready'ye çekilince workflow tüm adımları geçiyor. Aynı key ikinci kez gelince yeni workflow açılmıyor. Kill switch her şeyi durduruyor. Event log'dan zaman çizelgesi çıkarılabiliyor.

---

## Faz 2: Tek ajan, tek repo (≈2–3 hafta)

**Amaç:** Implementer'ı gerçek yapmak.

- **ACP client activity'si:** `claude-agent-acp`'yi headless başlatır, `session/update` akışını event log'a yazar, heartbeat gönderir. İzin isteklerini politika tablosuna göre cevaplar veya insana sorar.
- **Worktree ve sandbox:** Windows'ta Docker veya WSL2 (Devin CLI sandbox'ı Windows'ta yok). Ağ allowlist'i ve fail-closed çalışma: sandbox kurulamazsa adım başlamaz.
- **Repo başına `environment.yaml`:** `initialize`, `maintenance`, `knowledge`. Build doğrulaması bir activity'dir; kanıtı (test sayıları) log'a yazılır. Başarısız build `disengaged` task'ı açar.
- **Bütçe:** adım öncesi rezervasyon, bitince gerçek maliyetle mahsup. %80'de uyarı, %100'de dur.
- Hook'lar: yıkıcı komut engeli (`git-guardrails`), `.env` ve anahtar dosyalarına yazma engeli. Güvenlik yalnız hook'a bırakılmaz, sandbox da uygular.

**Çıkış kriteri:** 5 gerçek, küçük ticket PR'a dönüyor. Her PR için token, maliyet, süre ve CI sonucu event log'da. Bütçe aşımı durdurup soruyor.

---

## Faz 3: Plan → Implement → Verify döngüsü (≈2 hafta)

- **Netlik kapısı:** `plan` skill'inin Disambiguation fazı. Kritik belirsizlikte sorular n8n ile gider, workflow signal bekler. Belirsizlik yoksa varsayımla devam eder (Devin kuralı).
- **Planner:** salt okunur rol. Çıktısı spec, kabul kriterleri ve görev listesi; Jira'ya yorum olarak yazılır. Yüksek riskte plan insan onayına gider.
- **Native vs subagent:** mevcut karar tablosu. Subagent'lar Temporal child workflow olarak çalışır, her birinin kendi bütçe rezervasyonu vardır.
- **Verify:** CI başarısız olursa aynı model bir üst effort'la tekrar dener. 3 tur sınırı aşılırsa insana gider.
- **Adım checkpoint'i:** her adım sonunda worktree'de commit. "Şu adımdan yeniden dene" bu commit'lerle yapılır (Devin'in revert/fork deseni).

**Çıkış kriteri:** CI ilk denemede geçme oranı ve eskalasyon oranı ölçülüyor. Native ve subagent kararları loglanıyor.

---

## Faz 4: Bağımsız review ve insan kapısı (≈2 hafta)

- **Reviewer:** salt okunur, **implementer'dan farklı sağlayıcı** (ACP ile `codex-acp` veya OpenCode). Her review **taze bir session**'da başlar (Devin `/loop` deseni).
- Bağlamı `REVIEW.md`, standartlar ve kabul kriterleri. Çıktı şeması: Approve / Request Changes / Needs Discussion. Bulgular **Blocker / Major / Minor / Nitpick** dereceli ve dosya:satır referanslı.
- Blocker bulgu çıkarsa implement adımına döner (3 tur). Bloklamayan bulgular takip task'ı olur (`disengaged`).
- **İnsan onayı:** n8n mesajı ve T3 Code. Onay merge'e götürür; red gerekçesiyle implement'e döner.
- Opsiyonel: **Devin Review'u shadow mode'da** ikinci görüş olarak bağla. Hiçbir zaman kapı olmaz, yalnız sinyal üretir.

**Çıkış kriteri:** İnsan red oranı ve review tur sayısı dashboard'da. Merge yalnız onayla oluyor (branch protection doğrulandı).

---

## Faz 5: Gözlemlenebilirlik ve routing (≈2 hafta)

- **Dashboard:**
  - İnsan kuyruğu (Needs you / Working / Idle / Done etiketleri), takılı workflow sayısı.
  - Bütçe ve sağlayıcı kotaları; 5 saatlik pencere ve haftalık tempo.
  - Başarı oranları: CI ilk deneme, merge, eskalasyon.
  - **Merged PR başına maliyet** ve merge oranı (Devin Analytics'ten).
- **Alarmlar:** bütçenin %80'i, X dakikadır takılı workflow, 24 saatten uzun bekleyen insan işi.
- **Rol skor tablosu:** aylık çıkar ve routing tablosunu güncelle. Refusal fallback kuralını ekle.
- Claude Code'un ve ACP olaylarının OTel çıktısını aynı kollektöre bağla.

**Çıkış kriteri:** Bir ayın verisiyle routing tablosunda en az bir satır, veriye dayanarak güncellenmiş.

---

## Faz 6: Hafıza ve retro (≈2 hafta)

- Worker'lar event log'a `memory_proposed` olayı yazar. Tek ve seri çalışan konsolidasyon adımı bu önerileri `memory/*.md`'ye işler. Çelişkide PR açılır.
- **Retro skill:** PR boyunca olanları özetler. "Ajan nerede takıldı, hangi tool reddedildi, hangi adım tekrarlandı" analizini event log'dan yapar (Devin Coach fikri). Çıktısı hafıza önerisi veya yeni skill/kural önerisi.
- Haftalık sleep-time job: eski hafızayı temizler, index'i günceller.

**Çıkış kriteri:** En az bir retro önerisi skill olarak birleşmiş ve sonraki task'larda kullanılmış (event log'da görünür).

---

## Faz 7: Tetikleyiciler ve hedef workflow'ları (≈3 hafta)

- Devin Automations alanlarıyla bir `workflow.yaml` şeması:
  - `triggers`: GitHub (issue comment, PR, check run, push), schedule, webhook.
  - `preflight`, `run_as`, `agent_mode`, `mcps`, `network_policy`, `machine`.
  - `limits`: `spend_per_run`, `rate` (pencere), `queueing`, `batching`.
  - PC Erwin'e özgü ekler: `idempotency_key`, `budget_parent`, `max_rounds`, `escalation`.
- İlk şablonlar: **Fix CI Failures**, **Weekly Dependency Update**, **Stale PR Cleanup**, **Catch bugs in merged PRs**.
- **Goal workflow (Bots karşılığı):** epic seviyesinde hedef; ticket önerir ve öneriler `disengaged` + "Awaiting human approval" ile açılır.

**Çıkış kriteri:** En az iki zamanlanmış automation, bütçe ve rate limit içinde, insan onay kapısıyla çalışıyor.

---

## Faz 8 (opsiyonel): Genişleme

- **JEV:** Faz 1'den beri loglanan kural tablosu kararlarıyla eval yap. Triage ve tier kararını JEV'e devret. Önce shadow çalıştır, sonra karar ver.
- **Devin Cloud worker adaptörü (API v3):** VM, tarayıcı veya E2E gerektiren işler için.
  - Session `tags` alanına Jira key yazılır; `max_acu_limit` görev bütçesinden türetilir.
  - Sonuç PR'ı yine faz 4'teki review ve insan kapısından geçer.
  - Maliyet ayrı sağlayıcı satırı olarak API eşdeğerine çevrilir.
- **OpenHands:** çok karmaşık işler için ikinci worker; aynı ACP veya adaptör arayüzüyle.
- **Kokpit:** T3 Code'un arkasına "agent host" süreci (Devin daemon ve `acp-host` deseni). Kokpit kapansa da ajan sürer; yeniden bağlanınca olaylar tekrar oynatılır.

---

## Zaman çizelgesi özeti

| Faz | Süre (tahmini) | Bağımlılık | Kritik risk |
|---|---|---|---|
| 0 Sözleşmeler | 1 hf | — | Şema değişince geri dönüşüm maliyeti |
| 1 İskelet | 2 hf | 0 | Temporal ve n8n operasyon yükü |
| 2 Tek ajan | 2–3 hf | 1 | Windows'ta sandbox kurulumu |
| 3 Döngü | 2 hf | 2 | Netlik kapısında aşırı soru sorma veya hiç sormama |
| 4 Review | 2 hf | 3 | Reviewer sağlayıcısının ACP olgunluğu |
| 5 Gözlem | 2 hf | 2 (paralel başlayabilir) | Kota okunamazsa tahmin hatası |
| 6 Hafıza | 2 hf | 4 | Konsolidasyon çakışmaları |
| 7 Tetikleyiciler | 3 hf | 4, 5 | Kontrolsüz maliyet; rate limit şart |
| 8 Genişleme | açık uçlu | 5, 6 | Devin API'nin değişkenliği |

Toplam çekirdek (faz 0–6): yaklaşık **13–14 hafta** tek kişilik tempo. Faz 5, faz 3'ten itibaren paralel yürüyebilir.

---

## Her fazda sorulacak üç soru

1. Bu adımın durumu **yalnız Temporal ve event log'da** mı tutuluyor? (Başka bir yerde tutuluyorsa tasarım hatası.)
2. Bu kural bir araçla (hook, CI, sandbox, branch protection) zorlanabiliyor mu? Zorlanabiliyorsa md dosyasında değil, o araçta durmalı.
3. Bu değişiklik **görev başına maliyeti** ve **insan kuyruğunu** nasıl etkiliyor? Ölçülmüyorsa bitmiş sayılmaz.
