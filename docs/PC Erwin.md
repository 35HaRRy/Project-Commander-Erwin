#### Before developing the structure

- Deciding working environment for agents
    - Temporal = akışın kendisi ve beklemeler
    - T3 Code = agent & harness thread managent
    - LangGraph = Bir adımın içindeki akıl yürütme.
    - Claude Code & Codex & OpenCode = software development
    - OpenHands = Very complex development
    - JEV = To simplyfy deciding steps
    - n8n = Structured operations (messaging, notifying, approving)
    - Jira = Issue-tracking platform
- Araçların tanımını belirleme kuralları
    - aynı talimatı üçüncü kez yapıştırıyorsan **skill**
    - ayrı context gerekiyorsa **subagent**
    - her seferinde olması gerekiyorsa **hook**
    - başka repoya taşınacaksa **plugin**
- Why Agentic Workflows are a distributed computing problem?
We want to scale this work horizontally, so instead of having 30+ developers on a platform, I need to build for the same scenario across all the agents I oversee.
    1. Break a complex workflow into individual tasks to keep the context window small and contained to only the task that needs to be completed.
    2. These tasks have components that are sequential or can be done concurrently, but we need to assume that ALL happen independently.
    3. The deployment of an agent in a long-running workflow must be idempotent.
    4. Given that any independent task can fail at any time (non-determinism), the workflow must gracefully handle failures and retry the task.
    5. Each state of the task, whether completed or failed, needs to be added to an append-only log that is edited programmatically (not by agents).

#### Types of architectures and approachs

| **Platform Type** | **Best For** | **Key Advantage** |
| --- | --- | --- |
| Centralized | Strict control | Unified governance |
| Decentralized | Scalability | Independent operation |
| Hierarchical | Complex workflows | Structured delegation |
| Federated | Multi-organization | Shared resources |
- The *most effective* AI orchestration strategies combine **multiple platform types** to balance **control** and **flexibility** based on specific **business requirements**.
- An example for hierarchical or central control → composed of a main harness agent, a lead agent for a given queued task, and under the lead agent, a set of specialized subagents for each stage in the state machine.

**Types of LLM Agent Architectures**

- Routing-Focused Architecture
- Resource-Invoking Agent Architecture
- Recall-Enhanced Agent Architecture:
    - Can access both immediate and extended memory.
    - This capability ensures consistency in multi-phase or long-duration tasks.
- Layered Evaluation Agent Architecture
- ReAct Agent Architecture

| **Component** | **Primary Function** | **Key Benefit** |
| --- | --- | --- |
| LLM Core | Process inputs & generate responses | Natural language understanding |
| Memory Systems | Maintain context across interactions | Conversation continuity |
| Decision Logic | Determine appropriate actions | Smart routing & responses |
| Tool Integrations | Connect to external systems | Extended capabilities |
| Feedback Mechanisms | Refine performance over time | Continuous improvement |
- [x]  What should be final architecture?
    - Central control reponds first request and redirect it to another customized agent orchestration → JEV?
    - Uygulamaları, yapıları veya yaklaşımları anlatan md dosyaları olmalı.
    - **Karar (2026-11-30):** Merkezi kontrol düzlemli hiyerarşik mimari. Merkezde LLM ajanı değil, deterministik workflow var.
        - **Temporal:** Tek orkestratör ve durumun tek doğruluk kaynağı. Her task bir workflow, her adım bir activity.
        - **Jira:** İş kaynağı ve insan görünürlüğü. Durum Temporal'dan Jira'ya tek yönlü yansıtılır.
        - **n8n:** Yalnız kenar entegrasyonlar (Jira webhook → Temporal başlatma, bildirim/onay mesajları). İş mantığı içermez.
        - **Claude Code / Codex / OpenCode:** Headless, sandbox içinde geliştirici ajan.
        - **JEV:** Karar noktaları (triage, grilling gerekli mi, mod, tier). Faz 1'de kural tablosu, faz 2'de JEV. Faz 1 kararları JEV eval verisi olarak loglanır.
        - **T3 Code:** Kalır. İnsanın ajan thread'lerini izlediği ve müdahale ettiği kokpit. Worktree/sandbox yaşam döngüsü idempotent bir Temporal activity'sidir.
        - **LangGraph:** Çıkarıldı. Adım içi akıl yürütmeyi agent harness yapıyor; üçüncü bir state machine durumu iki yerde tutar.
        - **OpenHands:** Faz 2'ye ertelendi. Önce tek güçlü ajanla baseline kurulur.
        - İlk isteği ayrı bir "main harness agent" LLM'i değil, Temporal workflow'u karşılar ve JEV'i çağırır.
    - [x]  Proje geliştirme, görev tamamlama, kod geliştirme ve syntax vs kullanımı için standartları neler olmalı? Bunlar md dosyaları olarak tutulmalı
        - **Karar (2026-11-30):** İki katman: orkestratör reposunda global standartlar, her proje reposunda bunları ezen projeye özel dosyalar.
            - `AGENTS.md`: Kısa giriş ve linkler. `CLAUDE.md` buna yönlendirir.
            - `docs/standards/workflow.md`: DoR, DoD, branch/PR/commit isimlendirmesi, task durumları.
            - `docs/standards/coding.md`: Yalnız linter'ın yakalayamadığı kurallar.
            - `docs/standards/security.md`
            - `docs/architecture/`: ADR formatında mimari kararlar.
            - `memory/`: Semantic hafıza dosyaları.
            - Temel kural: Araçla (lint, CI, hook) zorlanabilen her kural md'de değil o araçta durur.

#### Agentic memories

- **Working Memory:** Aktif görev ve mevcut oturum sırasındaki context penceresidir.
- **Episodic Memory:** Geçmiş etkileşimlerin, olayların ve sonuçlarının kaydıdır. Deneyimleri kaydeder.
- **Semantic Memory:** Kullanıcı tercihleri, alan bilgisi ve nesnel gerçekler gibi yapılandırılmış bilgilerdir. Store knowledge
- **Procedural Memory:** Ajanın görevleri nasıl yapacağını belirleyen kurallar, iş akışları ve becerilerdir. Store skills.

**Pattern Overview**

- **Learning Procedures from Experience:** Recall past successful trajectories.
- **Tiered Memory Hierarchy:** Organize long-term and short-term memory.

![image.png](image%201.png)

![image.png](image%202.png)

- **Reflective memory consolidation** is the process by which an AI agent reviews past logs, interactions, and raw memories to distill lessons, spot patterns, update outdated facts, and compress data into durable long-term memory.
- **Memory maintenance:** Clean up and remove/update old memories. Sleep time memory, agent atıl durumdayken eldeki veri üstünden reasoning yapıp hafızaya kayıt yapmak.

![image.png](image%203.png)

![image.png](image%204.png)

**Memory evulation**

![image.png](image%205.png)

- [x]  What should be final approach for agentic memory?
    - **Karar (2026-11-30):** Hafıza tipleri ve depoları:
        
        | Tip | Nerede | Kim yazar |
        | --- | --- | --- |
        | Working | Harness context'i (compaction harness'ta) | Harness |
        | Episodic | Append-only event log (Temporal history + Postgres tablosu) | Yalnız kod |
        | Semantic | Proje reposunda `memory/*.md` + index, git ile versiyonlu | Konsolidasyon adımı |
        | Procedural | Skill'ler ve kural md'leri | Retro ve konsolidasyon |
        - Paralel yazma: Worker'lar semantic/procedural hafızaya doğrudan yazmaz; event log'a "hafıza önerisi" yazar. Tek ve seri çalışan konsolidasyon adımı (task kapanışındaki retro + haftalık sleep-time job) önerileri birleştirir. Çelişkide PR açılır, insan onaylar. Bedeli: güncelleme bir sonraki task'ta görünür.
        - 4 özellik ↔ 4 pattern: Reusability ↔ Learning Procedures, Compaction ↔ Tiered Hierarchy, aynı yaklaşımı farklı probleme uygulama ↔ Reflective Consolidation, revizyon/referans/index ↔ Memory Maintenance.
    - Own the memory and the harness yourself.
    - Herhangi bir bilgilinin hafıza ile çelişmesi durumunda hafızadaki bilgi geçersizdir.
    - Tekrar tekrar yapılan işler ve hataların önüne geçmek için kurallar md dosyaları ve skill'ler oluşturma.
    - Paralel worker’ların aynı hafızaya yazması (çakışma) durumunda worker asıl hafızayı değiştirmez kendi session’ı için standart bir isimlendirmeyle hafıza dosyasının kopyasını oluşturur ve bunu değiştirir. Görev sonunda ticket kapatılmaz ve
        - ilgili ticket’a hafıza çakışma uyarısı eklenir
        - kullanıcıya giden iş tamamlandı bildirimine bu uyarı eklenir
    - 4 pattern’in herbirinden en iyi özelliklerin almak
        1. Reusability
        2. Compaction
        3. Using same approach on different problems
        4. Revisions, references, indexes

#### Steps of handling a task by agents

- Shoud the first step be grilling target task? or is every thing clear enough to start developing? Is target task too complex to start whitout any grilling session. 
→ First phase: User should decide on platform or response of notification message.
→ Next phase: JEV should decide.
- No need to handle it like real dev team does. One agent is capable of doing most of sdlc tasks so monitorizing, reviewing and correcting what that one agent does (feedback loop) are more important then orchestration.
- Engineers are supervisor now. That one agent already met all the requirements for that task. Antoher agent(s) should review that task and make supervisoning easier  for engineer.
- Decision between
    - **subagent-driven:** Each task is evaluated both individually and collectively at the end. **With a subagent tool:** dispatch the reviewer on the most capable available model.
    - **native:** no independent review until the end. Runs well with a mid-tier session model, since the plan carries the design.
    
    → First phase: Agent should decide by itself based on rules.
    
    - [x]  What should be final rules of decision for between subagent-driven and native development methods?
        - İşlemlere ayrı context gerekiyorsa veya bağımsız işlemler ile yapılabiliyorsa **subagent**
        - Tek adımda bitebilen veya birbirlerine bağımlı işler ile subagent maaliyeti yüksek süreçler **native**
        
        olmalı.
        
        - **Karar (2026-12-01):**
            - **Subagent-driven**, aşağıdakilerden en az biri doğruysa:
                - Planda en az 3 bağımsız görev var (farklı dosya/modüle dokunuyorlar, birbirinin çıktısını beklemiyorlar).
                - Bir görev ayrı context gerektiriyor (büyük araştırma, başka repo).
                - İş risk etiketli (güvenlik/veri); her görev tek tek review edilir.
            - **Native:** En fazla 2 görev, görevler aynı dosya/durumu paylaşıyor ya da iş tek oturumda bitiyor.
            - Kararsız kalınırsa native.
            - İki modda da sondaki bağımsız review zorunlu.
            - Subagent'lar oturum içinde değil, Temporal child workflow'u olarak çalışır.
        
    
    → Next phase: JEV should decide.
    
- **LLM routing:** Defining mechanism of choosing right multi provider & llm & sub-agent & effort should work on that task?
    - Oturum ortasında model değiştirme.
    - Fiyat ve benchmark'ları kendi eval'inle doğrula.
    - Önce düşük effort ile dene, olmazsa yüksekle tekrar et. Her şeyi baştan yüksek effort ile yapınca daha maaliyetli. Yüksek effort gözden kaçan ayrıntıyı düzeltir, yanlış yaklaşımı düzeltmez.
    - Model seçerken token başına değil görev başına maliyete bak. Ucuz model aynı iş için daha fazla token yakıyorsa bi anlamı yok.
    - [x]  What should be finale decision table and prompt for LLM routing?
        - **Karar (2026-12-01):**
        
        | Tier | İş tipleri | Birincil | Yedek (farklı sağlayıcı) | Başlangıç effort |
        | --- | --- | --- | --- | --- |
        | Ucuz | Intake sınıflandırma, log özeti, test iskeleti, dokümantasyon, boilerplate | Haiku | DeepSeek V4.1 Flash Free (OpenCode) | low |
        | Orta | Standart özellik, test yazımı, refactor | Sonnet | Sol | medium |
        | Üst | Planlama/mimari, zor hata, güvenlik hassas review | Opus / Fable | Astra | high |
        - **Yükseltme:** CI hatası (kaçan ayrıntı) → aynı model, bir üst effort. Review yaklaşımı reddetti (yanlış yöntem) → bir üst tier. Üst tier de başarısızsa → insan.
        - Oturum ortasında model değişmez; yükseltme, devir özetiyle yeni oturum açar.
        - Reviewer her zaman implementer'dan farklı sağlayıcı, en az orta tier.
        - **Prompt:** Faz 1'de yok, deterministik kural tablosu. Faz 2'de JEV girdisi `{iş tipi, etiketler, risk, tahmini dosya sayısı, rol skor tablosu}`, çıktısı `{tier, model, effort, gerekçe}`.
        - Tablo aylık rol skor tablosuyla güncellenir; ölçü görev başına maliyettir.
- Delegated agents and subagents process the task.
    - **Bütçe:** Story başına token/dolar tavanı, aşılırsa dur ve insana sor.
    - Completes developement & test on new feature/bug branch and deploye it if it’s tagged as “deploy”.
    - Creates a new task if needs on Jira
        - That task should be created with "Awaiting human approval" status and "disenga" label.
        - Notifies main-scrum agent about requirment of new task?
        - [x]  What are the conditions of creating new task. Why should it be needed?
            - **Karar (2026-12-01):**
                - **Açılır:** (a) kapsam dışı bulgu (ilgisiz bug, teknik borç), (b) task bütçe/kapsamı aşıyor → bölme önerisi, (c) eksik önkoşul/blocker, (d) reviewer'ın bloklamayan bulguları için takip task'ı.
                - **Açılmaz:** Kendi bütçesini uzatmak, aynı işi tekrar yapmak veya mevcut kabul kriterinin içindeki iş için.
                - **Neden:** PR küçük ve kapsamında kalır, bulgular kaybolmaz.
                - Açmadan önce benzer task aranır. Yeni task "Awaiting human approval" + `disenga` ile açılır; bildirimi n8n insana yapar.
        - Tasks have “disenga” label. If a task has this label this task shouldn’t be workable.
- After pr merge
    - Create change summary and update [READ.ME](http://READ.ME) and relavent documents if needs.
    - Retro: pr boyunca yapılanlardan ders çıkarma. İlerisi için verimli not. superpowers: writing-skills kullanımı.
- Notifiying when limit is reached for each provider
- If the log shows that the Research Agent wrote a failed task, the Lead Agent will flag a GitHub issue. Furthermore, all other concurrent agents will proceed to other tasks until the queue is complete.
- [x]  What should be final steps of handling a task by agents?
    - **Karar (2026-11-30):** Her geçiş append-only log'a yazılır.
        1. **Intake:** Jira'da "Ready" ve `disenga` etiketi yok → n8n → Temporal workflow. Jira key idempotency anahtarıdır.
        2. **Triage:** Tip, risk, tier, mod (native/subagent). Faz 1 kural tablosu, faz 2 JEV.
        3. **Netlik kapısı:** Definition of Ready kontrolü. Başarısızsa grilling: sorular n8n ile kullanıcıya gider, workflow cevabı bekler (Temporal signal).
        4. **Plan:** Salt okunur planner → spec, kabul kriterleri, görev listesi. Yüksek riskli işte plan insan onayına gider.
        5. **Implement:** Worktree + sandbox, TDD. Her adımda bütçe kontrolü.
        6. **Verify:** CI (test, lint, güvenlik taraması). Hata → 5.
        7. **Bağımsız review:** Farklı sağlayıcı. Red → 5.
        8. **İnsan onayı:** Onay → merge. Red → gerekçesiyle 5.
        9. **Merge ve deploy:** `deploy` etiketi varsa deploy.
        10. **Post-merge:** Doküman/README güncelleme, retro, hafıza önerileri.
        11. **Kapanış:** Metrik kaydı, Jira'da Done.
        - 6 ve 7'deki döngüler en fazla 3 tur; aşılırsa insana eskalasyon.

#### Agents and skills of those agents

![image.png](image%206.png)

- Bir rol, şu dört **izinler, bağlam/bilgi, model/effort, bağımsızlık** (inceleyen ≠ yazan) özellikkten en az birinde farklıysa var olmalı.
- Özel sistem prompt’u ile alt agent’lara sen şusun demenin artık anlamı yok. Orchestrator agent bu işe yapabilir.
- Agent’ta olması gereken bileşenler: girdi/çıktı şeması, kabul kriteri, izin listesi, bütçe (adım/token), durma ve eskalasyon koşulu, doğrulama (test/CI).
- Agent rollerine farklı bir bakış → planner (salt okunur), implementer, test writer (bağımsız), reviewer (bağımsız, salt okunur, farklı sağlayıcı), ops-triage (salt okunur). Altıncı olarak retro. “Frontend agent / backend agent” gibi alan rollerini, ancak izin veya bağlam gerçekten farklıysa ekle.
- **Öğrenme:** Her thread için `{rol, iş tipi, model, effort, token, maliyet, CI geçti mi, yeniden iş, review bulguları}` kaydet; aylık “rol başına skor tablosu” ile tabloyu güncelle.
- Session verimliliğini artırmak için Claude mod (Skill, ajan, hook, MCP bağlantıları paketi) kullanılabilir.
- Agent’s output should be attached or linked it to a task.
- **Scrum master / planer agent**
    - Main & lead agent plans tasks and delegates them.
    - Reviwer agent has to use another LLM rather than developer agent uses. This agent decides it.
    - Skills which this agent has
        - **spec kit:** Creates detailed plan for target tasks with those skills.
- **Test writer agent**
    - [x]  What should be definition of this agent? Which tasks and skils should this agent have?
    - [x]  Or should we consider this agent under coder agent? So do we realy need test writer agent?
    - **Karar (2026-12-01):** Varsayılan olarak ayrı rol yok; implementer TDD ile kendi testlerini yazar. Ayrı test writer yalnız risk etiketli işlerde çalışır: kabul testlerini implementasyondan önce yalnız spec'e bakarak yazar, yalnız test dizinine yazma izni vardır, implementasyonu görmez (bağımsızlık farkı).
- **Coder / implementer agent**
    - Specializes on coding frontend and backend apps.
    - Tasks are based on plan are created by speck kit’s skills.
    - Doesn’t miss security details of code development.
    - Creates a pr based on development is made and update status of the task.
    - Skills which this agent has
        - supwerpowers
            - This agent applies spec & todos are created by superpowers’s brainstroming skills.
            - Worktree’yi Superpowers’ın `using-git-worktrees`’ı değil T3 Code/adapter yönetmeli.
            - Subagent: `subagent-driven-development` ile oturumun içinde değil Temporal ile dışarıda yönetilmeli.
        - ponytail
        - github
        - find-docs
        - context7
        - modern-web-guidance
        - graphify
        - codegraph
        - anatomy
        - impeccable
        - ui-ux pro
- **Code reviewer:** an agent reviews chagens of development pr and comments about it.
    - If code reviewer agent’s comment is possitive, n8n notifies user.
    - If the comment is negative, triggers new task delegation with updated task content based on reviewer agent’s description.
    - When Langgraph notifies user, if human approves it, merges the pr
    - If human rejects it, triggers new task delegation with updated task content based on user’s description.
        - The status of the task should be updated based on the step where the "Superpowers" skill is currently running. The output of the step should be added to the task.
    - [x]  What kind of skills should this agent have?
        - **Karar (2026-12-01):** Reviewer salt okunur.
            - `code-review`: Standart ve spec uyumu (DoD, kabul kriterleri)
            - `superpowers:requesting-code-review` → yalnız `code-reviewer.md` şablonu: reviewer'ın inceleme talimatı. Skill'in oturum içinde subagent başlatan kısmı kullanılmaz; reviewer'ı Temporal başlatır.
            - `security-review`
            - `ponytail-review`: Gereksiz karmaşıklık
            - `github`: Yalnız okuma ve yorum
            - `codegraph`, `graphify`: Etki alanı
            - `find-docs` / `context7`: API kullanım doğrulaması
            - `modern-web-guidance`: Yalnız frontend değişikliklerinde
            - Çıkarılanlar: `superpowers` paketinin geri kalanı (implementasyon süreci), `ponytail` yazma modu.
            - Not: `superpowers:receiving-code-review` reviewer'ın değil implementer'ın skill'idir (review bulgularını işlerken).

#### Security, error, monitoring and report

- Security meauserments for the app not code development
    - Agents should have tasks which are allowed and not allowed (deletion) to do.
    - Using sandboxes
    - Sadece kullanıcı onayı ile gerçekleştirilebilen işlemler
    - [x]  What should be other topics?
        - **Karar (2026-12-01):**
            - **Secret'lar:** Ajan production secret'larını görmez; proje başına kısa ömürlü, dar yetkili token.
            - **Git yetkisi:** Main'e push ve force push yok, branch protection açık; merge yalnız insan onayıyla.
            - **Sandbox ağ erişimi:** Yalnız izin listesindeki adreslere çıkış.
            - **Prompt injection:** Issue metni, web sayfası, bağımlılık README'si veri sayılır, talimat değil.
            - **Tedarik zinciri:** Yeni bağımlılık eklemek insan onayı gerektirir.
            - **Veri gizliliği:** Hangi projenin kodunun hangi sağlayıcıya gidebileceği tanımlanır. Ücretsiz modeller (DeepSeek V4.1 Flash Free) gizli projelerde kullanılmaz.
            - **Yıkıcı komutlar:** Hook ile engellenir (`git-guardrails`).
            - **Kill switch:** Tüm workflow'ları tek komutla durdurma.
            - **Denetim izi:** Kimin (ajan/insan) neyi onayladığı event log'da.
- Handling errors
    - Result of failed process should return meaningful message to user.
    - Failed process shouldn’t break any ongoing process.
    - User should easly reaches and debugs error logs.
    - Ajan yaptığı işi başka bir ajana sıfır bi session'da kontrol ettir.
    - [x]  What should be other topics?
        - **Karar (2026-12-01):**
            - **Hata sınıfları:** Geçici (rate limit, ağ) → artan beklemeyle otomatik retry. Deterministik (CI kırıldı) → ajana geri, 3 tur sınırı. Kalıcı (yetki, bütçe) → insana.
            - **Takılı ajan:** Temporal activity timeout + heartbeat.
            - **Idempotency:** Aynı PR, Jira task'ı veya yorum iki kez oluşmaz; anahtar Jira key + adım adı.
            - **Temizlik:** İptal/başarısız workflow'un worktree, branch ve açık PR'ı temizlenir veya işaretlenir.
            - **Sağlayıcı kesintisi:** Routing tablosundaki yedek modele geçiş.
            - **Correlation ID:** Her log satırında Jira key + workflow id.
- Monitoring
    - The app should have event dairy.
    - Detailed dashboard metrics & reports?
        - Token usage by per agent & skill & provider so on
        - Time of usage per agent & skill & provider so on
        - PR report, which metrics does this report have?
            - Completing time
            - How much time spends for each step
            - [x]  What should be other metrics?
                - **Karar (2026-12-01):** Lead time (Ready → merge); ajan çalışma süresi ile insan bekleme süresi ayrı; review tur sayısı; CI koşu ve hata sayısı; PR başına token ve maliyet; adım başına model/effort; değişen dosya ve satır sayısı; reviewer bulguları (önem derecesine göre); insan red sayısı ve gerekçeleri; eskalasyon sayısı.
        - Statictics of tasks
            - [x]  What should be columns of these statistics?
                - **Karar (2026-12-01):** Jira key, proje, tip, risk, mod (native/subagent), tier, model, effort, başlangıç, bitiş, süre, token, maliyet, retry sayısı, review tur sayısı, CI ilk denemede geçti mi, insan müdahalesi sayısı, sonuç (merged/rejected/failed/cancelled), hata kategorisi, hafıza önerisi sayısı.
        - Summary of these metrics are placed on dashboard
            - Token usage
            - Task count: on going, failed, pending, scheduled so on
            - Metrics point detailed reports
            - [x]  What should be other metrics?
                - **Karar (2026-12-01):**
                    - **İnsan kuyruğu:** Onay bekleyen işler ve bekleme süreleri (en önemli metrik).
                    - **Bütçe:** Bugünkü/aylık harcamanın bütçeye oranı ve kalan kota, sağlayıcı bazında.
                    - **Takılı workflow sayısı.**
                    - **Başarı oranları:** CI ilk denemede geçme, merge, eskalasyon oranları.
                    - **Rol skor tablosu.**
        - [x]  What should be other topics and metrics?
            - **Karar (2026-12-01):**
                - **Alarm eşikleri** (n8n bildirir): bütçenin %80'i harcandı; workflow X dakikadır takılı; insan kuyruğunda 24 saatten uzun bekleyen iş.
                - **Proje filtresi:** Tüm görünümler projeye göre filtrelenebilir.
                - **Log saklama süresi** belirlenir.
    - [x]  How should token management be handled?
        - Creating and checking buffer limit. If there is space, continue else stop.
        - **Karar (2026-12-01):**
            - **Hiyerarşik bütçe:** Aylık global → proje → task (story tavanı) → adım.
            - **Rezervasyon:** Adım başlamadan tahmini maliyet ayrılır; bitince gerçek maliyet düşülür, fazlası geri bırakılır. Ayrılamıyorsa adım başlamaz.
            - **Tampon:** Bütçenin %10–15'i rezerv. Rezerve inildiğinde yeni iş alınmaz, yarım kalan adım kesilmez.
            - **Eşikler:** %80'de uyarı, %100'de dur ve insana sor.
            - **Sağlayıcı rate limit'leri:** Ayrı takip edilir. Limitte yedek modele geçilir; ikisi de doluysa Temporal timer ile beklenir.
            - **Bütçe ile sağlayıcı limiti farkı:** Bütçe "bu işe harcamaya değer mi?" sorusudur, dolunca insan karar verir. Sağlayıcı limiti (5 saatlik pencere, haftalık limit) "şu an kapasite var mı?" sorusudur.
            - **Birim:** Bütçe API-eşdeğeri maliyet (token × API liste fiyatı) ile tutulur; abonelikle de API ile de koşan işler karşılaştırılabilir kalır.
            - **Adım öncesi çift kontrol:** Önce task bütçesi (yoksa insana sor), sonra sağlayıcının 5 saatlik penceresi ve haftalık temposu.
            - **Haftalık tempo:** Haftanın geçen oranı kadar kota (+ tampon) harcanmış olabilir. Tempo aşılırsa kullanıcıya seçeneklerle sorulur: (a) işleri yedek sağlayıcıya kaydır, (b) düşük öncelikli işleri ertele, (c) tempoyu aşarak devam et, (d) tüm yeni işleri durdur. Kullanıcı cevap verene kadar yeni iş başlamaz, yarım adım kesilmez.
            - **5 saatlik pencere:** Dolunca o sağlayıcıdaki işler pencere açılana kadar bekler veya yedek modele gider.
            - **Etkileşimli kullanım rezervi:** Haftalık kotanın %20'si kullanıcının kendi oturumlarına ayrılır; ajanlar bu paya dokunmaz.
            - **Kota okunamıyorsa:** Kendi token sayacımızla tahmin edilir; limit hatası gelince sağlayıcı sıfırlanma zamanına kadar "dolu" işaretlenir.
