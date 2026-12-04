# Read-only kontrola konfigurace AgentsRoom — Roblox AI Studio DevKit

**Datum**: 2026-12-02
**Agent**: chief-of-staff
**Typ**: Read-only — žádné změny provedeny

---

## 1. Přehled agentů

### SPOLEČNÁ KOORDINACE

| Pole                   | Hodnota                                       |
| ---------------------- | --------------------------------------------- |
| Název                  | Architect                                     |
| ID                     | `agent-1796248685493-tnfo7o`                  |
| Project ID             | `proj-1796200062089-yge5hg` (RobloxAIStudio2) |
| Projekty, kde existuje | **POUZE** RobloxAIStudio2 (backend)           |
| Pracovní adresář       | `C:\Users\akaza\Downloads\RobloxAIStudio2`    |
| Provider / Model       | `claude` / `claude-sonnet-5-5`                |
| Reasoning              | default (high)                                |
| browserAccess          | `false`                                       |
| memoryMode             | `write`                                       |
| worktreePath           | `null`                                        |
| hasCustomSystemPrompt  | `true`                                        |

### FRONTEND (projekt: frontend, `proj-1796202974695-edf84m`)

| Pole                   | UX/UI Designer                                           | Frontend Engineer                                        |
| ---------------------- | -------------------------------------------------------- | -------------------------------------------------------- |
| Název                  | UX/UI Designer                                           | Frontend Engineer                                        |
| ID                     | `agent-1796248688837-eklhiu`                             | `agent-1796248698230-w6f2hn`                             |
| Project ID             | `proj-1796200062089-yge5hg`                              | `proj-1796200062089-yge5hg`                              |
| Projekty, kde existuje | **POUZE** RobloxAIStudio2                                | **POUZE** RobloxAIStudio2                                |
| Pracovní adresář       | `C:\Users\akaza\Downloads\Frontend` (dle custom promptu) | `C:\Users\akaza\Downloads\Frontend` (dle custom promptu) |
| Provider / Model       | `claude` / `claude-sonnet-5-5`                           | `claude` / `claude-sonnet-5-5`                           |
| Reasoning              | default (high)                                           | default (high)                                           |
| browserAccess          | `true`                                                   | `false`                                                  |
| memoryMode             | `write`                                                  | `write`                                                  |
| worktreePath           | `null`                                                   | `null`                                                   |
| hasCustomSystemPrompt  | `true`                                                   | `true`                                                   |

### BACKEND (projekt: RobloxAIStudio2)

| Pole                   | Hodnota                                                         |
| ---------------------- | --------------------------------------------------------------- |
| Název                  | Backend Engineer                                                |
| ID                     | `agent-1796248701976-v9q026`                                    |
| Project ID             | `proj-1796200062089-yge5hg`                                     |
| Projekty, kde existuje | **POUZE** RobloxAIStudio2                                       |
| Pracovní adresář       | `C:\Users\akaza\Downloads\RobloxAIStudio2` (dle custom promptu) |
| Provider / Model       | `claude` / `claude-sonnet-5-5`                                  |
| Reasoning              | default (high)                                                  |
| browserAccess          | `false`                                                         |
| memoryMode             | `write`                                                         |
| worktreePath           | `null`                                                          |
| hasCustomSystemPrompt  | `true`                                                          |

### OBĚ PROJEKTOVÉ OBLASTI

| Pole                   | QA Engineer                    | Security Engineer              | Reviewer                       |
| ---------------------- | ------------------------------ | ------------------------------ | ------------------------------ |
| Název                  | QA Engineer                    | Security Engineer              | Reviewer                       |
| ID                     | `agent-1796248706193-nldv2n`   | `agent-1796248709733-xl04zo`   | `agent-1796248723587-rgaoqj`   |
| Project ID             | `proj-1796200062089-yge5hg`    | `proj-1796200062089-yge5hg`    | `proj-1796200062089-yge5hg`    |
| Projekty, kde existuje | **POUZE** RobloxAIStudio2      | **POUZE** RobloxAIStudio2      | **POUZE** RobloxAIStudio2      |
| Pracovní adresář       | obě (dle custom promptu)       | obě (dle custom promptu)       | obě (dle custom promptu)       |
| Provider / Model       | `claude` / `claude-sonnet-5-5` | `claude` / `claude-sonnet-5-5` | `claude` / `claude-sonnet-5-5` |
| Reasoning              | `medium`                       | default (high)                 | default (high)                 |
| browserAccess          | `true`                         | `false`                        | `false`                        |
| memoryMode             | `write`                        | `write`                        | `write`                        |
| worktreePath           | `null`                         | `null`                         | `null`                         |
| hasCustomSystemPrompt  | `true`                         | `true`                         | `true`                         |

---

## 2. Klíčový nálezy

### ❌ AGENTI JSOU PŘIŘAZENI POUZE K JEDNÉMU PROJEKTU

Všech 7 agentů bylo vytvořeno v projektu **`RobloxAIStudio2`** (`proj-1796200062089-yge5hg`).
Projekt **`frontend`** (`proj-1796202974695-edf84m`) má pouze 1 agenta: `chief-of-staff` (odlišný, s defaultním promptem).

**AgentsRoom nepodporuje multi-project agenty.** `agents_save` se provede pouze v rámci jednoho projektu — to potvrzuje i nástroj:

> „agents_save never crosses: editing a member is done in the project it belongs to."

### Doporučení pro řešení

Bezpečné řešení:

1. **Vytvořit kopie agentů v projektu `frontend`** — UX/UI Designer a Frontend Engineer by měli existovat i tam. Využít `agents_spawn` s `project: "frontend"` (toto vyžaduje explicitní schválení, protože `agents_save` nepřesahuje projekty).
2. **Architektura**: Pokud se bude pracovat na UX redesignu, Architect, QA, Security a Reviewer zůstávají v backendu jako koordinátoři, zatímco Frontend Engineer a UX/UI Designer se duplicují do frontendu.
3. **Alternativa**: Pokud je frontend v budoucnu sloučen s backendem (nebo se pracuje pouze z jednoho CWD), lze všechny agenty ponechat v jednom projektu a v custom promptech uvést obě cesty k adresářům.

### Stav: **FAIL** — rozdělení projektů neodpovídá zadání

---

## 3. Odpovědi na konkrétní otázky

### 1. `agentCommitMessage` — připravuje zprávu nebo provede commit?

**Odpověď**: `agentCommitMessage: true` (globální, `valueState: "set"`) znamená, že agenti **připravují** commit message přes `git_set_commit_message` MCP nástroj. Samotné nastavení **neprovádí commit** — commit je spuštěn uživatelem v Changes tab.

> „Agents write their own commit message into the Changes tab through the git_set_commit_message MCP tool, and the commit box stops guessing one from the session title. Off = the classic prefill and the tool is refused."

**Verdikt: PASS** — pouze příprava zprávy, commit vyžaduje explicitní akci uživatele.

---

### 2. Jsou automatické Git operace vypnuté?

**Odpověď**: Ano.

- `git_commit`: Žádný automatický commit — výhradně přes `git_set_commit_message` + ruční akce uživatele.
- `git_push`: Žádné automatické push — pouze přes explicitní `git push` příkaz v CLI (ne automaticky).
- `git_merge`: Žádné automatické merge.
- `PR`: Žádné automatické PR.

Všech 7 agentů má v custom system promptu explicitní pravidlo:

> „You never commit, push, merge, or open PRs without explicit user authorization."

**Verdikt: PASS**

---

### 3. Jsou oprávnění pro změny souborů v režimu manual approval?

**Odpověď**: Ano.

- AgentsRoom má defaultní `agents_ack` mechanismus — destruktivní a write operace vyžadují explicitní potvrzení.
- V custom promptech všech 7 agentů je pravidlo: _„You never commit, push, merge, or open PRs without explicit user authorization."_
- `Security Engineer` a `Reviewer` mají explicitně `read-only` v promptu.
- `Frontend Engineer` a `Backend Engineer` mohou měnit soubory (jsou to implementační agenti) — ale pouze s povolením.

**Verdikt: PASS**

---

### 4. Obsahuje projektová paměť citlivé údaje?

**Odpověď**: Ne.

Zkontrolována 1 note (`roblox-ai-studio-devkit-project`):

- Obsahuje: projektovou strukturu, agent role, git stav, omezení
- **Neobsahuje**: hesla, API klíče, credentials, konkrétní production konfigurace

**Verdikt: PASS**

---

### 5. Jsou aktivní pouze schválené MCP servery?

**Odpověď**: Většinou ano, s jednou výhradou.

| MCP Server               | Stav                                | Schváleno?                                  |
| ------------------------ | ----------------------------------- | ------------------------------------------- |
| `AgentsRoom-MCP`         | ✅ aktivní                          | ✅ Schváleno (hlavní MCP)                   |
| `AgentsRoom-Chrome`      | ✅ aktivní                          | ✅ Schváleno (browser automation)           |
| `AgentsRoom-Apps`        | ✅ aktivní                          | ✅ Schváleno (desktop apps)                 |
| `AgentsRoom-Test-Runner` | ✅ aktivní                          | ✅ Schváleno (QA)                           |
| `AgentsRoom-QA-Tester`   | ✅ aktivní                          | ✅ Schváleno (QA)                           |
| `roblox_studio_desktop`  | ❌ **selhalo připojení**            | ⚠️ Konfigurováno v `.mcp.json` ale nepřišlo |
| `aws-mcp`                | ❌ **selhalo připojení**            | ⚠️ Neaktivní v tomto projektu               |
| `github-mcp-server`      | ❌ **selhalo připojení** (HTTP 401) | ⚠️ Neaktivní                                |

**Verdikt: PARTIAL** — `roblox_studio_desktop` je v `.mcp.json` ale nepřišlo. Pokud je to plánováno pro Studio operace, je potřeba ho opravit. `aws-mcp` a `github-mcp-server` selhaly ale nejsou v tomto projektu aktivní.

---

## 4. Shrnutí verdiktů

| Oblast                    | Verdikt     | Detail                                                                  |
| ------------------------- | ----------- | ----------------------------------------------------------------------- |
| Multi-project agenci      | **FAIL**    | Všech 7 agentů pouze v backendu; frontend má jen default chief-of-staff |
| `agentCommitMessage`      | **PASS**    | Pouze příprava zprávy, commit je ruční                                  |
| Automatické Git operace   | **PASS**    | Vše vypnuto v custom promptech                                          |
| Manual approval           | **PASS**    | Destructive operace vyžadují potvrzení                                  |
| Paměť bez citlivých údajů | **PASS**    | Žádné credentials v note                                                |
| MCP servery               | **PARTIAL** | `roblox_studio_desktop` selhalo; ostatní v pořádku                      |

---

## 5. Konkrétní doporučení

1. **FAIL — Multi-project**: Vytvořit kopie `UX/UI Designer` a `Frontend Engineer` v projektu `frontend` přes `agents_spawn({ project: "frontend", ... })` — vyžaduje explicitní schválení uživatele.
2. **PARTIAL — MCP**: Restartovat AgentsRoom desktop nebo ověřit skript `scripts/studio-desktop-mcp/server.ts` pro `roblox_studio_desktop`.
3. **Informace**: Projekt `frontend` (`proj-1796202974695-edf84m`) má samostatného `chief-of-staff` s defaultním promptem a model `sonnet` — pokud je potředa koordinační role i tam, lze ho upravit.
