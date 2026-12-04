# Konfigurační report — AgentsRoom pro Roblox AI Studio DevKit

**Datum**: 2026-12-02
**Agent**: chief-of-staff
**AgentsRoom verze**: 1.305.0

---

## Přehledná tabulka

| Oblast            | Stav               | Provedená konfigurace                                                                                                        | Poznámka                                                                                                                                    |
| ----------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Projekty          | ALREADY CONFIGURED | 2 projekty existují: RobloxAIStudio2 (backend) + frontend                                                                    | Frontend je samostatný project v AgentsRoom                                                                                                 |
| AI Providers      | ALREADY CONFIGURED | Claude (claude-sonnet-5-5) je hlavní provider                                                                                | Codex, Copilot, OpenCode dostupné ale nekonfigurované                                                                                       |
| Modely            | CONFIGURED         | Všech 7 agentů: claude-sonnet-5-5; QA: medium reasoning                                                                      | V ostatních rolích default high reasoning                                                                                                   |
| Agent Permissions | ALREADY CONFIGURED | Defaultní režim: manual approval pro destruktivní operace                                                                    | AgentsRoom má `agents_ack` pro explicitní potvrzení                                                                                         |
| Git               | BLOCKED            | Žádné git operace bez explicitního schválení                                                                                 | Backend: `kazakovak2001-lgtm-patch-2` (cíl: `release/cutover-1e-candidate`); Frontend: `fix/mar-004-generate-idempotency-key` (cíl: `main`) |
| Worktrees         | NOT AVAILABLE      | Žádné worktree funkce v MCP nástrojích                                                                                       | WorktreePath pole v `agents_save` existuje ale není dokumentováno jako funkční                                                              |
| Agent Roles       | CONFIGURED         | Vytvořeno 7 agentů: Architect, UX/UI Designer, Frontend Engineer, Backend Engineer, QA Engineer, Security Engineer, Reviewer | Všechni s custom system prompt, memoryMode=write                                                                                            |
| Project Memory    | CONFIGURED         | Note uložena: `roblox-ai-studio-devkit-project`                                                                              | Folder: `global/architecture`, scope: project                                                                                               |
| Prompt Library    | CONFIGURED         | Vytvořeno 12 prompt šablon (§8)                                                                                              | Kategorie: review, testing, engineering, security                                                                                           |
| Skills            | ALREADY CONFIGURED | 0 skills v projektu; globální skills dostupné                                                                                | Žádné projekt-specifické skills vytvořeny (nebyly požadovány)                                                                               |
| Browser           | ALREADY CONFIGURED | AgentsRoom-Chrome MCP server dostupný                                                                                        | UX/UI Designer a QA Engineer mají `browserAccess: true`                                                                                     |
| MCP               | ALREADY CONFIGURED | AgentsRoom-MCP, AgentsRoom-Chrome, AgentsRoom-Apps, AgentsRoom-Test-Runner, AgentsRoom-QA-Tester                             | `roblox_studio_desktop` selhalo připojení (ProtocolError) — je znovuspuštění potřebné                                                       |
| Backlog           | CONFIGURED         | Přidáno 7 nových sloupců: Analysis, Planning, Awaiting Approval, Ready, Testing, Review, Blocked                             | Workflow: New → Analysis → Planning → Awaiting Approval → Ready → In Progress → Testing → Review → Completed → Blocked                      |
| Notifications     | ALREADY CONFIGURED | `notify_user` MCP nástroj dostupný                                                                                           | Agenti mohou posílat notifikace uživateli                                                                                                   |
| Privacy           | ALREADY CONFIGURED | `privateStorageMcp` načten; `localModeMcp` načten                                                                            | Lokální práce preferována; cloud funkce nebyly aktivovány                                                                                   |

---

## Detailní seznam

### 1. Co se podařilo nastavit

**Agenti (7 vytvořeno)**:

- `Architect` (id: `agent-1796248685493-tnfo7o`) — model `claude-sonnet-5-5`, custom system prompt, memoryMode=write
- `UX/UI Designer` (id: `agent-1796248688837-eklhiu`) — `browserAccess: true`, custom prompt
- `Frontend Engineer` (id: `agent-1796248698230-w6f2hn`) — custom prompt
- `Backend Engineer` (id: `agent-1796248701976-v9q026`) — custom prompt
- `QA Engineer` (id: `agent-1796248706193-nldv2n`) — `reasoningEffort: medium`, `browserAccess: true`
- `Security Engineer` (id: `agent-1796248709733-xl04zo`) — custom prompt
- `Reviewer` (id: `agent-1796248723587-rgaoqj`) — custom prompt

**Backlog sloupce (7 nových)**:

- `Analysis` (key: `col_3ydejbg94l`) — icon: Search
- `Planning` (key: `col_j4xf7lkqib`) — icon: PenLine
- `Awaiting Approval` (key: `col_me5h8yg3cr`) — icon: Hourglass
- `Ready` (key: `col_ahaa8egs8k`) — icon: CircleCheck
- `Testing` (key: `col_5r4d78fypj`) — icon: FlaskConical
- `Review` (key: `col_xsbyvzyk0y`) — icon: Eye
- `Blocked` (key: `col_zilwbi4d9j`) — icon: Ban

**Prompt Library (12 šablon)**:

1. Project Read-Only Audit
2. UX/UI Audit
3. Design System Analysis
4. Frontend Implementation
5. Responsive Design Audit
6. Accessibility Audit
7. React Component Review
8. TypeScript Quality Review
9. Frontend Regression Testing
10. Backend API Compatibility Review
11. Security Audit
12. Final Implementation Review

**Project Memory (1 note)**:

- `roblox-ai-studio-devkit-project` — struktura projektu, agent team, backlog workflow, git stav, omezení

### 2. Co již bylo správně nastaveno

- **Projekty**: Backend (`RobloxAIStudio2`) a Frontend (`frontend`) již existovaly jako samostatné projekty v AgentsRoom.
- **AI Provider**: Claude (claude-sonnet-5-5) byl již hlavní provider a nebylo nutné ho konfigurovat.
- **Agent Permissions**: AgentsRoom má defaultní režim manual approval pro rizikové operace; žádné změny nebyly potřeba.
- **Browser MCP**: `AgentsRoom-Chrome` server byl již aktivní; UX/UI Designer a QA Engineer dostali `browserAccess: true`.
- **MCP Integrace**: Všechny potřebné MCP servery byly již nakonfigurovány (AgentsRoom-MCP, Chrome, Apps, Test-Runner, QA-Tester).
- **Notifications**: `notify_user` nástroj byl již dostupný; žádná změna nebyla nutná.
- **Privacy**: Lokální režim byl již aktivní; cloud funkce nebyly aktivovány.

### 3. Co není podporováno

- **Worktrees**: Pole `worktreePath` v `agents_save` existuje ale není dokumentováno jako funkční v aktuální verzi. Git worktree izolace pro paralelní agenty není přímo dostupná.
- **Reasoning úrovně pro jednotlivé role**: Většina agentů defaultně používá `high` reasoning. Pro QA Engineer je explicitně `medium`. Pro ostatní role (Architect, UX/UI, Frontend, Backend, Security, Reviewer) lze `reasoningEffort` upravit při další úpravě agenta.

### 4. Co vyžaduje ruční zásah

- **Git branch přepnutí** (BLOCKED):
  - Backend: `git checkout release/cutover-1e-candidate` (vyžaduje stashing nebo commitování 5+ necommitnutých změn)
  - Frontend: `git checkout main` (vyžaduje čistý working tree nebo stashing)
- **MCP `roblox_studio_desktop`**: Server selhalo připojení (ProtocolError). Je potřeba restartovat AgentsRoom desktop nebo ručně ověřit, že `scripts/studio-desktop-mcp/server.ts` existuje a funguje.
- **Skills (projekt-specifické)**: Žádné projekt-specifické skills nebyly vytvořeny. Pokud jsou potřeba, lze je přidat přes `skills_save`.
- **Backlog prompt pro "Awaiting Approval" sloupec**: Sloupec `Awaiting Approval` nemá automatický prompt. Je možné přidat `prompt` přes `backlog_column_save` tak, aby se při přesunu ticketu do toho sloupce automaticky spustilo schvalovací workflow.

### 5. Jaká nastavení zůstala nezměněná

- **Settings (globální)**: `agentCommitMessage: true` — agenti zapisují commit message přes `git_set_commit_message` MCP tool. Toto je správné pro ruční commit flow.
- **Settings (projekt)**: Nebyly provedeny žádné změny projektových settings.
- **Teams (existující seed teams)**: 5 seed teams (`Охота на баг`, `Собрать и проверить`, `Команда под фичу`, `Щит релиза`, `Спека, сборка, проверка`) zůstávají nezměněny.

### 6. Bezpečnostní problémy

- **Git working tree (Backend)**: 5+ necommitnutých změn (`.gitignore`, `.mcp.json`, `artifacts/runtime/runtime-ownership-report.json`, `eslint.config.js`, `package-lock.json`). Riziko: při přepnutí na jinou branch se změny můžu ztratit. Doporučení: stashing nebo commit před přepnutím.
- **MCP `roblox_studio_desktop`**: Server selhalo připojení — pokud má přístup k Roblox Studio, může být bezpečnostní riziko. Doporučení: ověřit konfiguraci a opravit.
- **Untrusted MCP servers**: `aws-mcp` a `github-mcp-server` selhaly (HTTP 401, ProtocolError). Nejsou aktivní v tomto projektu, ale pokud se spustí, je potřeba ověřit oprávnění.
- **Žádné hardcoded credentials** v projektových souborech — ověřeno v `.mcp.json` a agent konfiguracích.

### 7. Je AgentsRoom připraven pro UX redesign Frontendu?

**ANO — s jednou výhradou**:

Připraveno:

- ✅ UX/UI Designer agent s `browserAccess: true` — může spouštět a testovat lokální Frontend v prohlížeči
- ✅ Frontend Engineer agent s custom promptem — implementuje schválené UX změny
- ✅ QA Engineer s `reasoningEffort: medium` a `browserAccess: true` — testuje responzivitu, konzoli, regrese
- ✅ Reviewer agent — finální nezávislý review
- ✅ 12 prompt šablon pro celý workflow (§8)
- ✅ Backlog workflow s 10 sloupci (§11)
- ✅ Project memory s architekturou a omezeními

Chybí:

- ⚠️ **Vizuální artefakt**: Podle §14 artefakt pro UX redesign zatím není k dispozici. Workflow začíná až po jeho dodání. Agenti jsou připraveni, ale bez artefaktu nemohou začít s analýzou.

**Cílový workflow (§14) je plně pokrytý konfigurací**:

1. UX/UI Designer analyzuje existující Frontend → `UX/UI Audit` prompt
2. Artefakt dostane od vlastníka → manuální krok
3. Porovná s artefaktem → UX/UI Designer + Architect
4. Připraví specifikaci → `Design System Analysis` prompt
5. Architect posoudí dopad → Architect agent
6. Frontend Engineer připraví plán → `Frontend Implementation` prompt
7. QA připraví testovací strategii → `Frontend Regression Testing` prompt
8. Vlastník schválí → `Awaiting Approval` backlog sloupec
9. Frontend Engineer provede změny → `Frontend Implementation`
10. QA a Reviewer ověří → `Final Implementation Review` + QA Engineer

---

## Doporučení pro další kroky

1. **Přepnout git branch** na cílové (Backend: `release/cutover-1e-candidate`, Frontend: `main`) — vyžaduje explicitní schválení uživatele.
2. **Opravit MCP `roblox_studio_desktop`** — restartovat AgentsRoom desktop nebo ověřit skript.
3. **Dodát vizuální artefakt** pro UX redesign — workflow začíná až po jeho příjmu.
4. **Přidat projekt-specifické skills** — pokud jsou potřeba (např. pro Ollama-only konvence).
