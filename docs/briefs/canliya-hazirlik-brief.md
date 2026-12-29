# Project-Commander-Erwin Canlıya Hazırlık ve Kapsam Brief Dokümanı

**Repo ve baz sürüm:** `35HaRRy/Project-Commander-Erwin` (`master` @ `27cdd3a`, 29 Aralık 2026)  
**Kaynak:** Product Owner (PO), QA Engineer (QA) ve UI/UX Designer (UI/UX) denetimleri + Owner kapsam kararları  
**Toplam kapsam:** 5 faz, 39 görev (37 canlıya hazırlık maddesi + 2 yeni kapsam maddesi: `H1`, `H2`)

## Kesinleşmiş Mimari Kararlar (Owner)

1. **Çoklu proje (`B1`):** İlk canlı sürüm tek repo ile sınırlı kalmayacak; tam çoklu proje ve proje bazlı repo izolasyonu sağlanacak.
2. **Gerçek subagent uygulaması (`A1`):** Riskli ve çok parçalı görevler tek oturuma indirgenmeyecek; gerçek subagent yürütme ve entegrasyon/PR akışı tamamlanacak.
3. **Uzaktan HTTPS/domain erişimi (`C1`, `C2`):** Dashboard ve API yerelle sınırlı kalmayacak; canlı HTTPS domain ve kimlik doğrulama/oturum katmanıyla dışarıdan güvenle erişilebilir olacak.
4. **Kota kararlarının gerçek akışa bağlanması (`B5`):** Sağlayıcı kota ekranı ve karar düğmeleri gizlenmeyecek; ilk sürümde gerçek iş akışı ve zamanlayıcıya bağlanacak.
5. **Yeni kapsam (`H1`, `H2`):** Jira kartlarına ek olarak GitHub Issues üzerinden görev alımı/eşitlemesi ve kapsamlı Ayarlar (Settings) sayfaları eklenecek.

---

## Faz ve Görev Sırası Özeti

| Sıra | Faz | Kod | Görev Başlığı | Kaynak | Öncelik |
| --- | --- | --- | --- | --- | --- |
| 1 | Faz 1 | **E1** | Master CI kırıklığı ve kararsız test kök nedeninin giderilmesi | PO | K |
| 2 | Faz 1 | **A2** | Birleştirilmemiş (CI/inceleme bloklu) işlerin Jira'da "Done" görünmesinin düzeltilmesi | PO | K |
| 3 | Faz 1 | **B1** | Çoklu proje repo izolasyonu ve proje kaydından repo/çalışma dizini yönetimi | PO | K |
| 4 | Faz 1 | **B2** | İzinli sağlayıcı ve gizlilik (`confidential`) politikasının tüm model adımlarında zorunlu kılınması | PO | K |
| 5 | Faz 1 | **C4** | `POST /subscription-accounts` komut yolu ve argüman doğrulamasının allowlist ile sıkılaştırılması | QA | K |
| 6 | Faz 1 | **C5** | İzole build sandbox konteynerinin `root` (UID 0) ve Docker soketinden arındırılması | PO, QA | K |
| 7 | Faz 1 | **D1** | Compose/SQL sabit parolalarının kaldırılması, `github-stub` ve canlı kurulum katmanının ayrılması | PO, QA | K |
| 8 | Faz 1 | **D5** | Canlıda `?fixture=` sahte veri modu ve `POST /simulated-runs` ucunun kapatılması | PO, QA, UI/UX | K |
| 9 | Faz 1 | **C3** | Kalıcı yeni iş alımı duraklatma (`kill-switch`) anahtarı ve dashboard düğmesi | PO | K |
| 10 | Faz 2 | **E2** | Temporal workflow sürüm yükseltme ve gerçek eski history fixture replay testleri | QA | K |
| 11 | Faz 2 | **A3** | Gerçek Jira akışlarında (`jira-lead/...`) kurtarma komutları ve açıklama değişikliği (replan) | PO, QA | K |
| 12 | Faz 2 | **A4** | Jira görevlerinin zamanlayıcı, WIP limiti, öncelik ve bağımlılık kontrolüne bağlanması | PO | K |
| 13 | Faz 2 | **A1** | Riskli ve çok parçalı görevler için gerçek subagent yürütme ve PR birleştirme akışı | PO | K |
| 14 | Faz 2 | **B3** | Bütçe hesabının sabit tahmin yerine gerçek model harcamasını işlemesi | PO | K |
| 15 | Faz 2 | **B4** | Proje kaydındaki aylık ve görev başı bütçelerin gerçek bütçe hesabına bağlanması | PO | Y |
| 16 | Faz 2 | **B5** | Sağlayıcı kota kararlarının gerçek iş akışı ve zamanlayıcıya bağlanması | PO | Y |
| 17 | Faz 2 | **D2** | `/health` sorgu fırtınasının azaltılması ve tüm `pg.Pool` örneklerine timeout/limit eklenmesi | QA | K |
| 18 | Faz 2 | **D4** | API `setInterval` arka plan görevlerinin çoklu replika güvenli (Schedule/lock) hale getirilmesi | QA | Y |
| 19 | Faz 3 | **C1** | Ana API ve 60+ yazma/kontrol ucuna kimlik doğrulama ve rol bazlı yetkilendirme | PO, QA | K |
| 20 | Faz 3 | **C2** | Dashboard loopback kısıtının canlı HTTPS domain + gerçek oturum/CSRF ve uzaktan kanıt linkleriyle değiştirilmesi | PO, QA | K |
| 21 | Faz 3 | **C6** | HTTP güvenlik başlıkları, rate limiting ve `allowUnsignedJiraEdits` fail-closed varsayılanı | QA | Y |
| 22 | Faz 3 | **C7** | Onay kuyruğuna eksik 4 onay türünün (eksik bilgi, bağımlılık, bütçe artışı, geri alma) eklenmesi | PO | Y |
| 23 | Faz 3 | **D3** | Streaming JSONL.gz yedekleme, şifreli harici S3 uyumlu depo, 26s/hata Slack uyarısı ve canlı geri yükleme runbook'u | PO, QA | Y |
| 24 | Faz 3 | **A5** | Yeniden açılan Jira görevinin yeni Run numarasıyla otomatik başlatılması | PO | Y |
| 25 | Faz 3 | **A6** | Run numarası girilmemiş Jira görevlerinin otomatik/uyarılı işlenmesi | PO | Y |
| 26 | Faz 3 | **E3** | `jiraLead` ve auth kontrat testleri, tek seferlik CI build ve güvenlik taraması | QA | Y |
| 27 | Faz 4 | **F6** | `decisionTokenPromise` önbellek kilidi, restart sonrası 403 kurtarma ve React `ErrorBoundary` | QA | K |
| 28 | Faz 4 | **F4** | Yıkıcı "Disconnect" butonuna etkilenen pinned Run sayısı gösteren onay adımı | UI/UX | K |
| 29 | Faz 4 | **F2** | Tanımsız 6 CSS sınıfının (`.kpi-*`, `.notice`, `.kv-list`, `.plan-text`, `.badge.task-budget`) tanımlanması | UI/UX | K |
| 30 | Faz 4 | **F1** | Budgets & Quotas sayfasına `<main class="page">` sarmalayıcısı ve dış kenar boşluğu | UI/UX | Y |
| 31 | Faz 4 | **F3** | Kesilen `Operator actor` girdisi ve mobilde ekranı kaplayan yapışkan üst bar düzeltmesi | UI/UX | Y |
| 32 | Faz 4 | **F5** | Role assignments düzenlenirken bayatlayan yeşil doğrulama bandının temizlenmesi | UI/UX | Y |
| 33 | Faz 4 | **F7** | SPA `<Link>` geçişleri, URL'de korunan filtre/sekme durumu ve açık 404 ekranı | UI/UX | Y |
| 34 | Faz 4 | **F8** | Tek tip proje seçici/aktör girişi, arkaplanda Refresh ve `Active WIP` KPI yönlendirme düzeltmesi | UI/UX | Y |
| 35 | Faz 4 | **G1** | `.agents-project-box` klavye odak halkasının (`:focus-within`) geri getirilmesi | UI/UX | Y |
| 36 | Faz 4 | **G2** | `health-status-bar` kapsayıcısının `role="img"` yerine `role="group"` yapılması | UI/UX | Y |
| 37 | Faz 4 | **G3** | 4 sayfadaki sekmeler için ortak WAI-ARIA `Tabs` bileşeni ve doğru `aria-label` | UI/UX | Y |
| 38 | Faz 5 | **H1** | GitHub Issues görev alımı (intake), durum/etiket/yorum eşitlemesi ve kurtarma desteği | Owner | Yeni |
| 39 | Faz 5 | **H2** | Kapsamlı Ayarlar (Settings) sayfaları (Proje, entegrasyon, WIP/zamanlayıcı, kill-switch, yedekleme) | Owner | Yeni |

---

## Faz 1: Yanlış Sonuçları, Güvenlik Açıklarını ve Altyapı Temelini Düzelt

### 1. E1 - Master CI kırıklığı ve kararsız test kök nedeninin giderilmesi (PO | K)
- **Sorun ve risk:** Son 5 `master` CI koşusunun 2'si kırmızı (son koşu `52380447528`: PostgreSQL kopması sonrası API `202` yerine `500` döndü; önceki `52171598795`: rapor ekranı testi zaman aşımı). Yeşil CI kapısı güvenilir değilse gerçek hata ile kararsız test ayırt edilemez ve kısa DB kopmalarında istek kaybolur.
- **Çözüm:** DB bağlantı kopması/reconnect senaryosunu yerelde tekrarlayıp ilgili route hata yönetimini düzelt; rapor ekranı testindeki zaman aşımı kök nedenini gider; master'da zorunlu yeşil CI kuralını doğrula.
- **Fayda ve yeni risk:** Yayınlanabilir sürüm netleşir; yalnızca testi tekrar çalıştırmak gerçek hatayı gizleyebileceği için kök neden düzeltilmeli.

### 2. A2 - Birleştirilmemiş (CI/inceleme bloklu) işlerin Jira'da "Done" görünmesinin düzeltilmesi (PO | K)
- **Sorun ve risk:** CI 3 turda düzelmezse veya bağımsız inceleme bloklarsa `jiraLead` hata atmadan bitiyor; 15 dakikalık eşitleme yalnızca `rejected` kaydına bakıp kalan her tamamlanmış akışı "Done" yapıyor. Canlıya çıkmamış iş bitti görünür, bağımlı görevler hatalı başlar.
- **Çözüm:** "Done" için gerçek birleştirme ve kapanış kanıtını zorunlu kıl; CI/inceleme blokajını "Blocked", diğer kanıtsız bitişleri "Failed" yap; geçmişte hatalı "Done" yapılmış kayıtları tara.
- **Fayda ve yeni risk:** Jira tek doğru durum kaynağı olur. Hedef Jira iş akışında "Blocked" geçişi yoksa kurulum kontrolünde uyarılmalı.
- **Kanıt:** `src/jira-reconciliation.ts` (116-122), `src/jira-reconciliation-store.ts`, `src/verification-activities.ts` (270).

### 3. B1 - Çoklu proje repo izolasyonu ve proje kaydından repo/çalışma dizini yönetimi (PO | K)
- **Sorun ve risk:** Birden çok proje kaydedilebiliyor ancak kod yazma, CI, inceleme ve merge adımları tek ortam değişkenini (`IMPLEMENTATION_GITHUB_REPOSITORY`) kullanıyor; repo eşleşmesi kontrol edilmiyor. B projesinin görevi A projesinin reposuna PR açıp veri sızdırabilir.
- **Çözüm (Çoklu proje kararı):** Kısa güvenlik kapısı olarak repo uyuşmazlığında fail-closed ret ekle; ardından repo, izole çalışma klasörü ve proje bazlı erişim bilgisini doğrudan proje kaydından (`src/project-store.ts` / `src/project-intake.ts`) taşı ve worker/implementer katmanında proje bazlı çalıştır.
- **Fayda ve yeni risk:** Çoklu proje gerçek ve güvenli çalışır; proje başına erişim bilgisi ve disk alanı yönetimi gerektirir.
- **Kanıt:** `src/activities.ts` (374-430), `src/worker.ts`, `src/project-intake.ts`.

### 4. B2 - İzinli sağlayıcı ve gizlilik (`confidential`) politikasının zorunlu kılınması (PO | K)
- **Sorun ve risk:** Proje kaydındaki `permittedProviders` ve `confidential` değerleri Jira görevine aktarılmıyor; boş liste "tümüne izinli" sayılıyor. Gizli proje kodu izinsiz bir dış sağlayıcıya gidebilir.
- **Çözüm:** Proje politikasını iş kabulünde sabitle, her model çağrısından önce doğrula; politika okunamazsa fail-closed reddet.
- **Fayda ve yeni risk:** Veri gizliliği teknik olarak zorunlu kılınır. Tek sağlayıcılı projelerde "inceleyici farklı sağlayıcı olmalı" kuralı çakışırsa iş başlamadan açık uyarı veya kural istisnası tanımlanmalı.
- **Kanıt:** `src/jira-task-input.ts` (88-106), `src/independent-review-activities.ts` (337-341), `src/planner.ts` (151), `src/agent-assignment-store.ts` (565).

### 5. C4 - `POST /subscription-accounts` komut yolu ve argüman doğrulamasının sıkılaştırılması (QA | K)
- **Sorun ve risk:** `src/subscription-accounts.ts` (57-67) komutun yalnızca `/${expected}` ile bitmesine bakıyor ve istemciden gelen `args`, `workspace`, `configHome` değerleriyle `src/subscription-auth.ts` (38-45) üzerinden alt süreç başlatıyor (RCE riski).
- **Çözüm:** Yalnızca sunucu tarafında sabit tanımlı allowlist adaptör ikililerine ve izinli dizinlere izin ver; keyfi argüman ve yol geçişini reddet.
- **Fayda ve yeni risk:** Komut enjeksiyonu yüzeyi kapanır; özel geliştirici/CI yolları için sunucu tarafı allowlist env değişkeni gerekir.

### 6. C5 - İzole build sandbox konteynerinin `root` (UID 0) ve Docker soketinden arındırılması (PO, QA | K)
- **Sorun ve risk:** `compose.native.yaml` worker'ı `user: root` ve `/var/run/docker.sock` ile başlatıyor; `src/isolated-build.ts` (1201-1216) `--user ${process.getuid()}:${process.getgid()}` geçtiği için sandbox da `0:0` çalışıyor. Host root yetkisi ve `root:root` dosya sahipliği riski doğar.
- **Çözüm:** Sandbox konteynerlerini daima sabit ayrıcalıksız UID/GID ile çalıştır; worker'ın Docker erişimini rootless Docker, Docker socket proxy veya ayrı izole makine ile sınırla.
- **Fayda ve yeni risk:** Güvenilmeyen proje komutları izole edilir; bind-mount dizinlerinde UID/GID sahipliği uyumlu ayarlanmazsa `EACCES` oluşabilir.

### 7. D1 - Compose/SQL sabit parolaları, `github-stub` ve canlı kurulum katmanının ayrılması (PO, QA | K)
- **Sorun ve risk:** `db/001-events.sql` ve `db/008-run-cancellation.sql` düz metin parolalar gömüyor; `compose.yaml` ve `compose.maintenance.yaml` zayıf varsayılan parolalar içeriyor; Postgres ve Temporal'da `restart` yok; Temporal `auto-setup` kullanıyor; `github-stub` ana compose dosyasında ve varsayılan GitHub API adresi ona gidiyor; `src/maintenance-worker.ts` (44-64) her açılışta DB sahibi yetkisiyle `010-maintenance-backup-retention.sql`'i `schema_migrations` dışından tekrar çalıştırıyor.
- **Çözüm:** Canlı ve test/yerel compose katmanlarını ayır (`compose.prod.yaml` / `compose.test.yaml`), zorunlu secret env'leriyle fail-fast açılış sağla, Postgres/Temporal için restart ve canlı Temporal kurulumu ekle, `maintenance-worker` DB owner yetkisini ve ham migration çalıştırmasını kaldır, mevcut DB'lerde parola rotasyonunu yeni bir migration ile yap.
- **Fayda ve yeni risk:** Tekrarlanabilir, güvenli ve en az yetkili canlı kurulum sağlanır; CI/test komutları yeni compose katmanına güncellenmeli ve mevcut veride parola/Temporal geçişi bakım penceresi ister.

### 8. D5 - Canlıda `?fixture=` sahte veri modu ve `POST /simulated-runs` ucunun kapatılması (PO, QA, UI/UX | K)
- **Sorun ve risk:** Dashboard'un 5 sayfası üretim derlemesinde korumasız `?fixture=...` ve `/dashboard/baseline?fixture=baseline` kabul ediyor; `POST /simulated-runs` her ortamda açık ve gerçek tablolara yazıyor. Operatör sahte veriyi gerçek sanabilir ve rapor/bütçeler bozulur.
- **Çözüm:** Her iki yolu varsayılanı kapalı açık bir geliştirme/test bayrağına (`VITE_ENABLE_FIXTURES=1` ve sunucu env'i) bağla; üretim build'inden fixture verilerini dışla.
- **Fayda ve yeni risk:** Canlıda yalnızca gerçek veriler görünür ve JS paketi küçülür; görsel ve Compose testlerinde bayrak açık tutulmalı.
- **Kanıt:** `dashboard/src/App.tsx` (108-125, 576-594), `BudgetsQuotasPage.tsx`, `ProjectHealthPage.tsx`, `RunReportsPage.tsx`, `src/api.ts` (673).

### 9. C3 - Kalıcı yeni iş alımı duraklatma (`kill-switch`) anahtarı ve dashboard düğmesi (PO | K)
- **Sorun ve risk:** `POST /kill-switch` yalnızca o anki işleri iptal ediyor, yeni iş alımını durdurmuyor; dashboard'da durdurma/kurtarma düğmesi yok. Kriz anında yeni işler hemen tekrar başlıyor.
- **Çözüm:** Kalıcı "alımı duraklat" (pause intake) durumu ekle; webhook, eşitleme ve zamanlayıcı bunu kontrol etsin; dashboard'a onaylı durdur/sürdür kontrolü ve aktif duraklatma uyarı bandı ekle.
- **Fayda ve yeni risk:** Tek hareketle güvenli duruş sağlanır; unutulan duraklatma iş biriktireceği için ekranda belirgin uyarı ve sürdürmede kademeli başlatma olmalı.
- **Kanıt:** `src/api.ts` (563-656), `dashboard/src/`.

---

## Faz 2: Çekirdek İş Akışı, Gerçek Subagent, Bütçe/Kota ve Dayanıklılık

### 10. E2 - Temporal workflow sürüm yükseltme ve gerçek eski history fixture replay testleri (QA | K)
- **Sorun ve risk:** `test/workflow-upgrade.test.mjs` (52-59) yalnızca kaynak kodda regex kontrolü yapıyor; `src/replay.ts` ise sadece yeni kodun ürettiği tek bir geçmişi oynatıyor. Faz 2'deki workflow değişiklikleri canlıda açık kalan işleri `NondeterminismError` ile kilitleyebilir.
- **Çözüm:** `lead` (`v1`, `v2`) ve `jiraLead` için kilit bekleme noktalarında kaydedilmiş gerçek Event History JSON fixture'larını `test/fixtures/workflow-histories/` altına ekle ve her PR'da `Worker.runReplayHistory` ile doğrula.
- **Fayda ve yeni risk:** Geriye dönük workflow kırılmaları merge öncesi yakalanır; yeni davranış değişikliklerinde `patched("<yeni-id>")` ve fixture sürümleme disiplini gerekir.

### 11. A3 - Gerçek Jira akışlarında (`jira-lead/...`) kurtarma komutları ve açıklama değişikliği (replan) (PO, QA | K)
- **Sorun ve risk:** Gerçek Jira işleri `jira-lead/${jiraKey}/${run}` kimliğiyle çalışıyor ancak kurtarma checkpoint'leri yalnızca `lead` akışında var; `submitRecoveryCommand` ve `handleJiraEdit` de yalnızca `lead/...` kimliğini arayıp `WorkflowNotFoundError` hatasını yutuyor. Plan reddedilince gerekçeyle yeniden planlama yapılmıyor.
- **Çözüm:** Kurtarma checkpoint'lerini ve reddedilen plan için yeniden planlamayı `jiraLead` akışına ekle; komut ve Jira edit sinyallerini DB'deki aktif workflow ID'sine (`lead_dispatches` / `lead_events`) yönlendir; teslim edilemeyen sinyali kaydet ve bildir; merge öncesi açıklama son halini karşılaştır.
- **Fayda ve yeni risk:** Geçici hatalarda iş kaldığı yerden devam eder ve kapsam değişiklikleri anında işlenir. Açık bekleyen işler için limit/hatırlatma gerekir ve küçük yazım değişikliklerinin yeniden planlama maliyeti Jira yorumunda belirtilmeli.
- **Kanıt:** `src/workflows.ts` (1785-1932), `src/run-recovery-api.ts` (126-135, 188-214), `src/jira-reconciliation.ts` (158-195).

### 12. A4 - Jira görevlerinin zamanlayıcı, WIP limiti, öncelik ve bağımlılık kontrolüne bağlanması (PO | K)
- **Sorun ve risk:** Zamanlayıcı yalnızca `simulated` iş tipini kabul ediyor; Jira webhook'u ve eşitleme işleri doğrudan başlatıyor. WIP limiti, öncelik, `blocks` bağımlılığı ve dosya çakışma kontrolü gerçek işlerde devreye girmiyor.
- **Çözüm:** Zamanlayıcıya gerçek `jira-lead` dispatch desteği ekle; Jira webhook ve eşitleme girişlerini zamanlayıcı kuyruğuna bağla; dosya çakışma kontrolünü planlama tamamlandıktan sonra ikinci kapı olarak çalıştır.
- **Fayda ve yeni risk:** Eşzamanlı yük, çakışan PR'lar ve kota tüketimi kontrol altına alınır; işler daha sıralı ilerler.
- **Kanıt:** `src/task-scheduler-dispatch.ts`, `src/api.ts` (`routeRun`), `src/jira-reconciliation-activities.ts`.

### 13. A1 - Riskli ve çok parçalı görevler için gerçek subagent yürütme ve PR birleştirme akışı (PO | K)
- **Sorun ve risk:** Riskli veya 3+ bağımsız alt görevli işler subagent moduna düşüyor ancak `jiraLead` içinde bu mod kapalı; uygulama simüle ediliyor, PR açılmıyor ve iş `JiraDeliveryPullRequestRequired` ile kesin başarısız oluyor. `src/subagent-execution-activities.ts` de gerçek kod yerine simüle kanıt üretiyor.
- **Çözüm (Gerçek subagent kararı):** Subagent child workflow aktivitesini mevcut gerçek native implementer (izole worktree + sandbox build/test) motoruna bağla; her alt görev kendi izole dalında gerçek değişiklik ve test kanıtı üretsin; alt görevler bitince deterministik sırayla tek Task dalında entegre edip tam doğrulama sonrası gerçek GitHub PR'ı aç; `jiraLead` içinde `patched(...)` sürüm korumasıyla etkinleştir.
- **Fayda ve yeni risk:** Riskli ve çok parçalı görevler gerçekten tamamlanır; alt görevler arası birleştirme çakışmaları için net kurtarma/hata yolu ve bütçe muhasebesi gerekir.
- **Kanıt:** `src/risk-gate.ts`, `src/triage.ts` (422-444), `src/workflows.ts` (1838-1911), `src/subagent-execution-activities.ts`, `docs/subagent-execution.md` (21).

### 14. B3 - Bütçe hesabının sabit tahmin yerine gerçek model harcamasını işlemesi (PO | K)
- **Sorun ve risk:** Her adımın gerçek maliyeti sabit token tahmininin %80'i olarak yazılıyor (tek geçişli iş hep 0,24 USD); uygulayıcının bildirdiği gerçek maliyet bütçeye işlenmiyor. 10 USD görev limiti ve aylık fren pratikte çalışmıyor.
- **Çözüm:** Planlayıcı, uygulayıcı, test yazarı ve inceleyicinin gerçek kullanım/maliyet bildirimlerini bütçe hesabına işle; bildirim yoksa ekranda "tahmini" göster ve üst sınırdan say; limit aşılınca sonraki adımı durdur (A3 ile birlikte bütçe onayı akışına bağla).
- **Fayda ve yeni risk:** Bütçe kapıları ve maliyet raporları gerçek tüketimi yansıtır; gerçek rakamlar daha yüksek olacağı için mevcut limitlerin gözden geçirilmesi gerekir.
- **Kanıt:** `src/budget.ts` (11-23, 80-90), `src/activities.ts` (549-560), `src/workflows.ts` (1826).

### 15. B4 - Proje kaydındaki aylık ve görev başı bütçelerin gerçek bütçe hesabına bağlanması (PO | Y)
- **Sorun ve risk:** Proje kaydındaki `monthlyUsd` ve `perTaskUsd` alanları saklanıyor ama okunmuyor; varsayılan 100 USD / 10 USD limitleri uygulanıyor.
- **Çözüm:** Proje oluşturma/güncelleme sırasında bütçe hesabını bu değerlerle aç ve senkronize et.
- **Fayda ve yeni risk:** Girilen ayar ile uygulanan limit birebir tutar; API'den elle değiştirilmiş mevcut limitler ezilmeden önce farklar raporlanmalı.
- **Kanıt:** `src/project-lifecycle.ts`, `src/pilot-readiness.ts`.

### 16. B5 - Sağlayıcı kota kararlarının gerçek iş akışı ve zamanlayıcıya bağlanması (PO | Y)
- **Sorun ve risk:** Sağlayıcı kapasite/yönlendirme depoları yalnızca API ve dashboard tarafından kullanılıyor; worker ve workflows bu kararları okumuyor. "Yeni işleri durdur" veya "yedek sağlayıcıya geç" düğmeleri etki etmiyor.
- **Çözüm (İlk sürümde bağla kararı):** Her model adımının başındaki provider seçiminde kapasite/yönlendirme politikasını sorgula; "pause new work" aktifse zamanlayıcı yeni iş başlatmasın; "fallback provider" varsa `B2` gizlilik/izinli sağlayıcı kuralına uyan yedek sağlayıcıya yönlendir; sağlayıcı API yanıtlarındaki gerçek kota/rate-limit başlıklarını otomatik kaydet ve veri yaşı (staleness) politikası uygula.
- **Fayda ve yeni risk:** Kota kararları gerçek operasyonel sonuç doğurur; bayat veya hatalı kota verisinin tüm sistemi kilitlememesi için veri yaşı ve güvenli davranış netleştirilmeli.

### 17. D2 - `/health` sorgu fırtınasının azaltılması ve `pg.Pool` timeout/havuz limitleri (QA | K)
- **Sorun ve risk:** `src/api.ts` (420-475) her `/health` çağrısında 48+ paralel tablo sorgusu yapıyor (`compose.yaml` her 3 saniyede bir çağırıyor) ve hiçbir `new Pool(...)` örneğinde `connectionTimeoutMillis`, `idleTimeoutMillis` veya `statement_timeout` yok. Yoğun trafikte havuz doyar ve takılı sorgular restart loop yaratır.
- **Çözüm:** Hafif liveness (`SELECT 1`) ile readiness kontrolünü ayır; tüm `pg.Pool` örneklerine uygun bağlantı, bekleme ve sorgu zaman aşımları ekle (bakım/export havuzu için ayrı yüksek timeout).
- **Fayda ve yeni risk:** DB havuz baskısı düşer ve takılı sorgular temizlenir; aşırı düşük `statement_timeout` uzun rapor sorgularını kesmemeli.

### 18. D4 - API `setInterval` arka plan görevlerinin çoklu replika güvenli hale getirilmesi (QA | Y)
- **Sorun ve risk:** `stuckWorkTimer` ve `schedulerTimer` dağıtık kilit olmadan API sürecinde çalışıyor; `stuck-work-monitor.ts` (146-180) önce Slack alarmı atıp sonra DB'ye yazıyor. Çoklu replikada çift Slack alarmı ve çakışan taramalar oluşur.
- **Çözüm:** İki görevi `maintenance-worker` üzerinde Temporal Schedule'lara taşı (veya PostgreSQL advisory lock ile tekil çalıştır); `stuck-work-monitor` içinde önce unique key ile idempotent DB rezervasyonu yap, yalnızca rezervasyonu kazanan çalıştırma Slack alarmı atsın.
- **Fayda ve yeni risk:** Çoklu replika dağıtımda tekil ve deterministik çalışma sağlanır; kilit/schedule gecikmeleri izlenmeli.

---

## Faz 3: Uzaktan HTTPS Erişimi, Kimlik Doğrulama, Süreklilik ve Kalan İş Akışı/Testler

### 19. C1 - Ana API ve 60+ yazma/kontrol ucuna kimlik doğrulama ve rol bazlı yetkilendirme (PO, QA | K)
- **Sorun ve risk:** `src/api.ts` ve alt router'lardaki 60+ yazma/kontrol ucunda kimlik doğrulama yok; `actor` serbest metne güveniyor. `src/maintenance-api.ts` (52-56) token'ı `timingSafeEqual` yerine `!==` ile karşılaştırıyor.
- **Çözüm:** Merkezi kimlik doğrulama (SSO/oturum + servis token'ı, sabit zamanlı `timingSafeEqual` karşılaştırma) ve okuma/yazma/yönetim rol ayrımı ekle; `actor` değerini istek gövdesinden değil doğrulanmış kimlikten al.
- **Fayda ve yeni risk:** Uzaktan erişim güvenli hale gelir, denetim kayıtları sahtelenemez. n8n, CLI betikleri ve testler token kullanacak şekilde güncellenmeli; acil erişim yolu tanımlanmalı.

### 20. C2 - Dashboard loopback kısıtının canlı HTTPS domain + gerçek oturum/CSRF ile değiştirilmesi (PO, QA | K)
- **Sorun ve risk:** `src/dashboard-api.ts` (586-629) yalnızca `localhost`/`127.0.0.1`/`::1` kabul ediyor (canlı domain'de `403` ile kırılıyor), boş `Origin`'e izin veriyor ve aynı süreç token'ını herkese döndürüyor. Slack kanıt linkleri `http://127.0.0.1:3000` ham JSON ucuna gidiyor.
- **Çözüm (Uzaktan HTTPS/domain kararı):** Yapılandırılabilir `DASHBOARD_PUBLIC_ORIGIN` ve trusted-proxy origin doğrulaması ekle; boş `Origin`'li mutating istekleri reddet; `C1` oturumuyla bağlantılı CSRF koruması kur; Slack/Jira linklerini `DASHBOARD_PUBLIC_ORIGIN` altındaki görev detay sayfasına yönlendir.
- **Fayda ve yeni risk:** Dashboard ve onay kanıtları her yerden güvenle açılır; yanlış CORS/proxy ayarı CSRF veya erişim engeline yol açabileceği için testlerle doğrulanmalı.

### 21. C6 - HTTP güvenlik başlıkları, rate limiting ve `allowUnsignedJiraEdits` fail-closed varsayılanı (QA | Y)
- **Sorun ve risk:** CSP, `X-Frame-Options`, `X-Content-Type-Options`, HSTS ve rate limiting yok. `JIRA_WEBHOOK_SECRET` boşsa `allowUnsignedJiraEdits: true` ile imzasız Jira edit ucu açık kalıyor (`src/api.ts` 251-254).
- **Çözüm:** Standart güvenlik başlıkları ve endpoint bazlı rate limiting ekle; üretimde webhook/edit imza doğrulamasını fail-closed yap.
- **Fayda ve yeni risk:** Clickjacking, MIME sniffing, imzasız müdahale ve DoS riskleri düşer; CSP Vite bundle/fontları, rate limit eşikleri ise meşru webhook patlamalarını engellememeli.

### 22. C7 - Onay kuyruğuna eksik 4 onay türünün eklenmesi (PO | Y)
- **Sorun ve risk:** Dashboard onay kuyruğu (`QUEUE_TRACKED_GATES`, `src/dashboard-api.ts` 294) yalnızca plan ve PR onayını gösteriyor; eksik bilgi, yeni bağımlılık, bütçe artışı ve geri alma (rollback) onayları sadece Slack'e bağlı.
- **Çözüm:** Kuyruğu `human_decision_requests` tablosundan tüm açık kapıları kapsayacak şekilde üret; geri alma onaylarını en üstte önceliklendir; eksik bilgi için metin yanıtı girişini ekle.
- **Fayda ve yeni risk:** Slack kesintisinde bile hiçbir bekleyen karar kaybolmaz; Slack ile dashboard'dan eşzamanlı yanıt çakışması test edilmeli.

### 23. D3 - Streaming yedekleme, şifreli harici depo, Slack uyarısı ve canlı geri yükleme runbook'u (PO, QA | Y)
- **Sorun ve risk:** `src/maintenance.ts` (221-249, 276-312) tüm Temporal geçmişini ve tablo hash'lerini RAM'de biriktiriyor (OOM/timeout riski); yedekler aynı sunucudaki Docker diskinde duruyor; başarısız yedek bildirilmiyor; canlı geri yükleme runbook'u yok.
- **Çözüm:** Temporal ve Postgres export'unu sabit bellekli streaming JSONL.gz formatına çevir (eski JSON yedeklerle geriye dönük uyumlu restore okuyucusu ile); yedek paketlerini istemci tarafında şifreleyip (`age` / AES-256-GCM) S3 uyumlu harici nesne deposuna yükle; başarısızlıkta veya 26 saati geçen bayat yedekte Slack uyarısı gönder; `docs/backup-retention.md` içine adım adım canlı geri yükleme prosedürünü yazıp bir kez uçtan uca doğrula.
- **Fayda ve yeni risk:** Büyük veri hacminde OOM olmadan yedek alınır ve RPO/RTO hedefleri disk/sunucu kaybında da korunur; dış depo gizlilik ve saklama politikalarına uymalı.

### 24. A5 - Yeniden açılan Jira görevinin yeni Run numarasıyla otomatik başlatılması (PO | Y)
- **Sorun ve risk:** Yeniden açılan görevde yeni Run numarası DB'de ayrılıyor ama Jira'ya yazılmıyor ve akış başlamıyor; eşitleme görevi tekrar "Failed" yapıyor (`src/run-recovery-api.ts` 166-174).
- **Çözüm:** Ayrılan Run numarasını Jira alanına yazıp zamanlayıcı üzerinden yeni akışı başlat; bekleyen yeniden açma kaydı varken eşitlemenin eski sonucu geri yazmasını engelle.
- **Fayda ve yeni risk:** Doğal Jira yeniden deneme akışı çalışır; yalnızca açık "Ready" geçişinde tetiklenerek kazara harcama önlenmeli.

### 25. A6 - Run numarası girilmemiş Jira görevlerinin otomatik/uyarılı işlenmesi (PO | Y)
- **Sorun ve risk:** Run numarası boş olan görevler webhook'ta `204` ile, eşitlemede `ineligible` olarak sessizce atlanıyor (`src/jira-webhook.ts` 86-89).
- **Çözüm:** Boş Run numarasını sistem otomatik `1` olarak atasın (veya açık etiket koşuluyla başlatıp eksikse açıklayıcı Jira yorumu bıraksın).
- **Fayda ve yeni risk:** Görevler sessizce kaybolmaz; mevcut tüm "Ready" görevlerin bir anda tetiklenmemesi için `A4` zamanlayıcı limiti ve açık etiket koşuluyla açılmalı.

### 26. E3 - `jiraLead` ve auth kontrat testleri, tek seferlik CI build ve güvenlik taraması (QA | Y)
- **Sorun ve risk:** Recovery/edit testleri yalnızca simulated `lead/...` ile koşuyor; `npm test` içinde `npm run build` ~30 kez tekrarlanıyor (`package.json` 12-54); CI tek 15 dakikalık job'da koşuyor ve `npm audit` / secret taraması yok.
- **Çözüm:** Gerçek `jira-lead/...` recovery/replan ve `C1`/`C2` negatif auth (`401/403`) testleri ekle; tek seferlik ön-build ve paralel CI job'larına böl; `npm audit --audit-level=high` ve gizli anahtar taraması ekle.
- **Fayda ve yeni risk:** Kritik üretim yolları ve güvenlik sınırları CI kapısı altına alınır, geri bildirim hızlanır; audit eşiği `high/critical` tutularak gereksiz hotfix blokajı önlenmeli.

---

## Faz 4: Arayüz Görsel/Etkileşim Güvenliği, Navigasyon ve Erişilebilirlik

### 27. F6 - `decisionTokenPromise` önbellek kilidi, restart sonrası 403 kurtarma ve React `ErrorBoundary` (QA | K)
- **Sorun ve risk:** `dashboard/src/api.ts` (28-33) başarısız ilk config isteğini önbellekte tutarak karar gönderimini kalıcı kilitliyor; API restart/çoklu replikada yeni rastgele token (`src/api.ts` 396-401) tüm açık sekmelere `403` verdiriyor; `ErrorBoundary` olmadığı için render istisnası beyaz ekran yaratıyor.
- **Çözüm:** Hatalı promise önbelleğini sıfırla, `403` sonrası tek seferlik idempotent token yenileme+retry ekle (`C1`/`C2` oturum/CSRF yapısıyla uyumlu), `main.tsx` ve sayfa kapsayıcılarına React `ErrorBoundary` ekle.
- **Fayda ve yeni risk:** Ağ kesintisi, deploy veya beklenmeyen veri biçimlerinde arayüz kilitlenmez; retry sırasında çift mutasyon olmaması için gate/revision idempotency korunmalı.

### 28. F4 - Yıkıcı "Disconnect" butonuna onay adımı eklenmesi (UI/UX | K)
- **Sorun ve risk:** `AgentsSettingsPage.tsx` (803-837, 1060-1068) "Test" butonunun hemen altındaki "Disconnect" butonuna tıklandığı anda onay istemeden aktif aboneliği kesip pinned Run'ları fail-closed durduruyor.
- **Çözüm:** Etkilenen aktif pinned Run sayısını gösteren onay penceresi/adımı ekle.
- **Fayda ve yeni risk:** Yanlış tıklamayla canlı kesinti önlenir; `test/dashboard-agents-behavior.test.mjs` onay adımına göre güncellenmeli.

### 29. F2 - Tanımsız 6 CSS sınıfının tanımlanması (UI/UX | K)
- **Sorun ve risk:** `dashboard/src/styles.css` içinde tanımsız olan `.kpi-label`, `.kpi-value`, `.notice` (`.info`/`.success`/`.danger`), `.kv-list`, `.plan-text` ve `.badge.task-budget` sınıfları KPI'ları, karar bildirimlerini, JSON artefaktlarını ve bütçe rozetlerini stilsiz/taşan halde render ediyor.
- **Çözüm:** Eksik sınıfları mevcut tasarım token'larıyla `styles.css`'te tanımla (veya ortak `OutcomeNotice` bileşenine bağla) ve görsel regresyon snapshot'larını güncelle.
- **Fayda ve yeni risk:** Kritik metrik, uyarı ve onay bileşenleri okunaklı ve tutarlı hale gelir.

### 30. F1 - Budgets & Quotas sayfasına `<main class="page">` sarmalayıcısı (UI/UX | Y)
- **Sorun ve risk:** `BudgetsQuotasPage.tsx` (428-451, 638-641) `<main className="page">` kullanmadığı için dış kenar boşluğu sıfır ve `<main>` landmark'ı eksik.
- **Çözüm:** Normal, loading ve error durumlarını `<main className="page">` içine al ve `budgets-quotas-*` referans görsellerini güncelle.

### 31. F3 - Kesilen `Operator actor` girdisi ve mobilde yapışkan üst bar düzeltmesi (UI/UX | Y)
- **Sorun ve risk:** `.agents-actor-control input` sabit `17.5rem` genişlikte e-posta adreslerini kesiyor; mobilde (`<= 640px`) 5 linkli `.topbar` 3 satıra sarılıp `sticky` olarak ekranın ~%16'sını kaplıyor (`styles.css` 31-42, 625-627, 684-686).
- **Çözüm:** Aktör alanını esnek genişlikli (ve `C1`/`C2` sonrası oturum kimliğiyle) göster; mobilde üst barı `static` veya yatay kaydırılabilir/daraltılabilir menüye çevir.

### 32. F5 - Role assignments düzenlenirken bayatlayan doğrulama bandının temizlenmesi (UI/UX | Y)
- **Sorun ve risk:** `AgentsSettingsPage.tsx` (1403-1426, 1471-1565, 1731-1737) dropdown değişikliklerinde yeşil `"Assignment validation passed"` bandını ve submit butonunu eski durumda bırakıyor.
- **Çözüm:** Taslak değiştiğinde doğrulamayı "güncel değil / önizleme gerekli" (dirty) durumuna çek ve yeniden doğrulanana kadar submit'i kilitle.

### 33. F7 - SPA `<Link>` geçişleri, URL'de korunan filtre/sekme durumu ve açık 404 ekranı (UI/UX | Y)
- **Sorun ve risk:** Düz `<a href>` linkleri tam sayfa yenileme yapıyor, `ProjectHealthPage` ve `BudgetsQuotasPage` filtre/sekme durumlarını kaybediyor, bilinmeyen `/dashboard/*` yolları 404 yerine sessizce `<QueuePage />` açıyor.
- **Çözüm:** Ortak SPA `<Link>` bileşenine geç (`scrollTo(0, 0)` + odak yönetimi + Cmd/Ctrl+tık desteği), sekme/filtre/arama durumunu URL query'sine yaz, tanımsız rotalara "Sayfa bulunamadı" + "Kuyruğa dön" ekranı ekle (`/dashboard` -> `/dashboard/` yönlendirmesiyle).

### 34. F8 - Tek tip proje seçici/aktör girişi, arkaplanda Refresh ve `Active WIP` KPI yönlendirmesi (UI/UX | Y)
- **Sorun ve risk:** 4 farklı proje seçici deseni (`Agents` sayfası sabit `'PILOT'` metin kutusu), 3 farklı aktör etiketi, mevcut veriyi silen tam ekran Refresh, bayat durumda çift Refresh butonu ve `Active WIP` KPI kartının `ALL` (Done/Failed dahil) listesine gitmesi.
- **Çözüm:** Tüm sayfalarda ortak proje seçici ve oturum/aktör bağlamı kullan; Refresh'i mevcut veriyi koruyan inline yenilemeye çevir (hata olursa üstte hata bandıyla); çift Refresh'i tekilleştir; `Active WIP` tıklamasını `wip` alt sekmesine yönlendir.

### 35. G1 - Klavye odak halkasının geri getirilmesi (UI/UX | Y)
- **Sorun ve risk:** `.agents-project-box input:focus { outline: none; }` odak göstergesini siliyor (`styles.css` 614-617, WCAG 2.4.7 ihlali).
- **Çözüm:** `.agents-project-box:focus-within` üzerine görünür odak çerçevesi ekle.

### 36. G2 - `role="img"` kapsayıcısındaki etkileşimli butonların düzeltilmesi (UI/UX | Y)
- **Sorun ve risk:** `ProjectHealthPage.tsx` (747-773) `role="img"` içine `<button>` segmentleri koyduğu için ekran okuyucular butonları gizliyor (WCAG 4.1.2 ihlali).
- **Çözüm:** Kapsayıcıyı `role="group"` + açıklayıcı `aria-label` olarak değiştir ve ilgili test seçicilerini güncelle.

### 37. G3 - Ortak WAI-ARIA `Tabs` bileşeni ve doğru `aria-label` (UI/UX | Y)
- **Sorun ve risk:** 4 sayfadaki sekmelerde `aria-controls`, `role="tabpanel"` (`aria-labelledby`), roving `tabIndex` ve ok tuşlarıyla geçiş eksik; `AgentsSettingsPage.tsx` (1190-1198) Refresh butonunu her sekmede `"Refresh subscriptions"` olarak duyuruyor.
- **Çözüm:** Ortak WAI-ARIA uyumlu `Tabs` bileşeni oluşturup 4 sayfada kullan ve Refresh butonunun `aria-label`'ını aktif sekmeye göre güncelle.

---

## Faz 5: Yeni Kapsam (GitHub Issues Desteği ve Kapsamlı Ayar Sayfaları)

### 38. H1 - GitHub Issues görev alımı (intake), durum/etiket/yorum eşitlemesi ve kurtarma desteği (Owner | Yeni)
- **Amaç ve sorun:** Uygulama şu an yalnızca Jira kartlarıyla görev alabiliyor; GitHub yalnızca PR/CI/merge aşamasında kullanılıyor. GitHub Issues kullanan projeler sisteme bağlanamıyor.
- **Çözüm kapsamı:**
  1. **Soyutlanmış kaynak (Issue Tracker) katmanı:** Görev alımı, durum güncellemesi, yorum bırakma, bağımlılık (`Blocked by`) okuma ve yeniden açma/açıklama güncelleme arayüzünü Jira ve GitHub Issues'ın ortak kullanacağı bir adaptör yapısına al (mevcut Jira davranışını bozmadan).
  2. **GitHub Issues webhook + periyodik reconciliation:** İmzalı GitHub `issues` / `issue_comment` webhook'u (`X-Hub-Signature-256`, fail-closed) ve 15 dakikalık kaçırılan olay eşitlemesi ekle; `A4` zamanlayıcısı, `B1` çoklu proje ve `B2` gizlilik kurallarıyla aynı kuyruğa bağla.
  3. **Durum, etiket, kurtarma ve kapanış:** GitHub etiket/durum eşlemesi (Ready, In Progress, Blocked, Failed, Done), kurtarma komutları (etiket/yorum/dashboard üzerinden), açıklama değişikliğinde replan sinyali ve PR birleşince Run özetiyle issue kapatma desteği ekle.
  4. **Dashboard uyumu:** Kuyruk, görev detayı, proje sağlığı ve rapor ekranlarında kaynak rozeti (Jira / GitHub) ve doğru harici linki göster.
- **Fayda ve dikkat edilecek yeni riskler:** Jira olmayan veya doğrudan GitHub Issues kullanan repolar ek araçsız yönetilir. Mevcut tablolar (`jira_key` / `jira_runs`) Jira anahtarı varsaydığı için kimlik formatı (ör. `owner/repo#123` veya proje anahtarı + issue no) benzersizlik ve geriye dönük uyumluluk gözetilerek tasarlanmalı; GitHub API rate limit'leri reconciliation sırasında yönetilmelidir.

### 39. H2 - Kapsamlı Ayarlar (Settings) sayfaları (Owner | Yeni)
- **Amaç ve sorun:** Şu an yalnızca dar kapsamlı `Agents & Subscriptions` ve `Budgets & Quotas` ekranları var. Proje ekleme/çıkarma, repo/gizlilik/bütçe politikaları, entegrasyon ayarları, WIP/zamanlayıcı limitleri, acil durdurma ve yedekleme ayarları arayüzde yönetilemiyor (yalnızca CLI/API/env).
- **Çözüm kapsamı:** Mevcut AI Studio Classic Dashboard tasarım dili (`Shell`, `tokens.css`, ortak bileşenler) ve `C1`/`C2` yetkilendirmesiyle uyumlu, sekmeli bir **Settings** alanı:
  1. **Projeler:** Proje ekleme, düzenleme ve devre dışı bırakma (issue kaynağı: Jira veya GitHub Issues, repo adresi, gizlilik/`confidential`, izinli sağlayıcılar, aylık ve görev başı bütçe limitleri, proje bazlı WIP limiti).
  2. **Entegrasyonlar ve Webhook'lar:** Jira, GitHub (PR + Issues) ve Slack bağlantı durumu, doğrulama/test düğmeleri, public origin ve webhook imza durumu (gizli anahtarlar/secret'lar asla düz metin geri dönmez, yalnızca ayarlı/maskeli durum ve güvenli güncelleme desteklenir).
  3. **Zamanlayıcı ve Çalışma Politikaları:** Global eşzamanlılık (WIP) limiti, öncelik ve dosya çakışma politikası, otomatik Run numarası / tetikleyici etiket ayarları.
  4. **İşletim, Güvenlik ve Yedekleme:** Onaylı acil durdurma / yeni iş alımını duraklat-sürdür (`C3`), yedekleme ve harici depo durumu (`D3`), son geri yükleme provası sonucu ve saklama süresi görünümü; tüm kritik değişiklikler için doğrulanmış `actor` ile denetim kaydı (audit log) ve onay adımı.
- **Fayda ve dikkat edilecek yeni riskler:** Operasyonel tüm ayarlar terminal/env bağımlılığı olmadan tek panelden yönetilir. Arayüzden değiştirilen hassas ayarlar (`confidential`, izinli sağlayıcılar, WIP, entegrasyonlar) yanlışlıkla prod akışını bozabileceğinden yalnızca yetkili rollere açık olmalı, doğrulama + onay adımı ve denetim kaydı zorunlu tutulmalıdır.
