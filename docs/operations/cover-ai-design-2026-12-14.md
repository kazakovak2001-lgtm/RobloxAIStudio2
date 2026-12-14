# Cover Generator — analýza a návrh AI generování obrázků (2026-12-14)

Stav: pouze analýza a návrh. Nebyl změněn žádný kód ani databázové schéma, nic se negenerovalo, žádný projekt se nezměnil.

## 1. Co existuje (ověřeno čtením kódu)

### AI providery a konfigurace

- Jediný povolený LLM provider je Ollama (`server/src/providers/providerFactory.ts:5`, rozhodnutí vlastníka 2026-12-02). Cloudová jména (`openai`, `anthropic`, `gemini`, `openrouter`, `groq`) se odmítají podle jména (`providerFactory.ts:17-18,47-56`).
- Kontrakt `LLMProvider` (`server/src/types/llm.ts:53-56`) je text → text: `generate(prompt) → Promise<string>`, volitelně `generateWithMeta`, `stream`. Není v něm žádná obrazová operace.
- Konfigurace: `DEFAULT_PROVIDER`, `DEFAULT_MODEL`, `OLLAMA_URL` / `OLLAMA_BASE_URL`, `OLLAMA_LOCAL`, `OLLAMA_TIMEOUT_MS` (`providerFactory.ts:44,72-78,187-197`, `.env.example:21-22`). Klíče cloudových providerů se pro výběr nečtou.
- Grep po `image`, `imagen`, `dall-e`, `gpt-image`, `stability`, `flux`, `replicate`, `images/generations` v produkčním kódu nenašel žádnou obrazovou integraci. Zásahy jsou falešné shody (`ReplicatedStorage`, `stability` jako index stability).
- `server/src/generation/assets/AssetGenerator.ts` a `AssetRegistry.ts` jen plánují sloty assetů (typy `Image`, `Decal`, `Texture`). Nevytvářejí bajty obrázků.
- Claude Code (`server/src/integrations/claude-code/`) generuje textové soubory (Luau, markdown). Gateway `127.0.0.1:31415` je pro text, ne pro obrazy.

### Storage a soubory

- Projektové JSON záznamy: kolekce `projects` v `kv_store` (PostgreSQL, JSONB). `SaaSProjectRepository.ts`.
- Durable zápis je `storage.setDurable(collection, id, record)` s potvrzením před úspěchem. Složené klíče `${projectId}:${id}` jsou už používány (`taskStore.ts`).
- Soubory Claude Code: `CLAUDE_CODE_PROJECTS_ROOT/<projectId>/`. Bezpečnost: `assertSafeProjectId` (regex), `realpath` musí zůstat uvnitř kořene (`workspaceDirectory.ts`). Tento kořen v tomto prostředí leží v `%TEMP%`, tedy není durable.
- Čtení souborů: jen JSON `GET .../claude-code/files/content` s textem do 512 KB. Binární soubory se neposílají.
- Statické servírování (`express.static`) v backendu není. Globální JSON limit je `1mb` (`server/src/index.ts:151`).
- `coverUrl` je textové pole projektu s limitem 2048 znaků (`projects.ts:420`). Žádný upload ani asset endpoint pro cover neexistuje.

### Autentizace a izolace

- Cookie `roblox_ai_token` nebo `Authorization: Bearer`. Vlastnictví projektu se ověřuje přes `requireProjectAccess` před každou operací (`routes/projects.ts`, `routes/claudeCode.ts`).

## 2. Co z toho plyne

1. **Varianta A (existující infrastruktura) nejde.** Jediný povolený provider je textový. Nelze jím vygenerovat obrázek.
2. **Varianta B (specializovaný obrazový model) je nutná, ale porušuje pravidlo.** Každý obrazový model je nový provider. Standing pokyn zní „Nepřidávej další LLM provider“ a rozhodnutí vlastníka z 2026-12-02 povoluje pouze Ollama. Varianta B tedy vyžaduje rozhodnutí vlastníka, ne technický krok.
3. **Lokální obrazový model přes Ollama není ověřen.** Nevím, zda aktuální Ollama build generuje obrazy. Je to nutné ověřit dříve, než se k němu cokoli napíše.
4. **Cover nesmí být SVG šablona.** Současný generátor nahradit, jinak jde o falešný AI výstup.

## 3. Datový tok (cílový)

```
Define (Game Concept + Map & Environment + genre/gameType)
  → POST /projects/:id/cover/generations      [202, durable job: pending]
  → promptBuilder(project)                     [čistá funkce, deterministická, ze skutečných polí]
  → ImageProvider.generate(prompt, style)      [nový port; není LLMProvider]
  → validace bajtů (magic bytes PNG/JPEG/WebP, rozměr, velikost ≤ 300 KB)
  → storage: collection projectCoverAssets, klíč `${projectId}:${assetId}`
       {assetId, projectId, mime, sha256, bytesBase64, style, promptHash, provider, model, createdAt}
  → job → succeeded, projects.coverAssetId = assetId  (reference, ne URL)
  → GET /projects/:id/cover?v=<sha256>          [vlastnictví ověřeno, Content-Type, ETag, Cache-Control]
  → UI: <img src="/api/projects/:id/cover?v=…">  (preview před uložením = stejný job, výběr styl)
Regenerace: nový job a nový assetId. Staré assety zůstávají (max N na projekt), přepnutí je změna reference.
```

Pokud job selže, reference se nemění a UI ukáže chybu s důvodem (execution failure) odděleně od persistence failure, podle `persistence.md`.

## 4. Požadavky

- **Podle skutečných parametrů hry:** prompt z `name`, `gameType`, `genre`, `description`, `gameConcept.vision`, `mapEnvironment.worldTheme`, `mapEnvironment.atmosphere` (pokud je uvedeno), `null` pole se do promptu nepíší (pravidlo z README).
- **Více stylů:** enum `styleId` (např. `crystal_cavern`, `neon`, `low_poly`, `minimal_dark`). Styl je vstup promptu, ne šablona.
- **Regenerace:** nový job, předchozí asset zůstává dostupný.
- **Restart:** job se ukládá průběžně. Běžící job po restartu → `interrupted` a neopakuje se automaticky (stejný vzor jako Claude Code, `hydrate()`). Asset je v durable storage, tedy přežije.
- **Izolace:** composite klíč, `requireProjectAccess` před každou cestou, test se dvěma projekty (cizí projekt dává 404).
- **Velikost a formát:** 1280×720, WebP nebo JPEG q≈85, ≤ 300 KB. Base64 v JSONB zvětší o třetinu (≈ 400 KB na řádek). Globální limit 1 MB se netýká, protože bajty se neposílají v JSON tělu.
- **Limity nákladů:** env `COVER_IMAGE_ENABLED` (výchozí `false`), `COVER_IMAGE_MAX_PER_PROJECT_DAY`, `COVER_IMAGE_MAX_PER_DAY_GLOBAL`, `COVER_IMAGE_TIMEOUT_MS`. Počítadlo v durable storage, kontrola před voláním providera. Provider `none` → job `failed` s důvodem `not_configured`, bez volání.

## 5. Porovnání variant

| Kritérium            | A: existující AI (Ollama) | B: specializovaný obrazový model                   |
| -------------------- | ------------------------- | -------------------------------------------------- |
| Umí generovat obrazy | Ne (text → text)          | Ano, po ověření modelu                             |
| Souhlas s pravidly   | Ano                       | Nutné rozhodnutí vlastníka (nový provider)         |
| Závislost na cloudu  | Ne                        | Lokální model: ne. Cloud: ano, porušuje rozhodnutí |
| Změna kódu           | Žádná smysluplná          | Port `ImageProvider`, adaptér, route, storage      |
| Náklady              | Nulové                    | Závisí na hardware (lokál) nebo ceně (cloud)       |

## 6. Doporučení

Nejmenší dlouhodobě udržitelné řešení:

1. **Vlastník rozhodne, který obrazový backend je povolen**: (a) lokální model běžící na 127.0.0.1 (např. ComfyUI nebo podobný server), nebo (b) schválený cloudový provider. Bez tohoto rozhodnutí nelze vybrat adaptér.
2. Před rozhodnutím ověřit, zda lokální Ollama podporuje generování obrazů. Pokud ano, varianta A se stane platnou.
3. Implementovat pipeline už teď s `ImageProvider` portem a výchozím providerem `none`. Cover pak zůstane prázdný s přesným stavem „AI image generation not configured“, žádná SVG náhrada.
4. Přidat regenerační job, storage assetu, route `GET /projects/:id/cover`, limity nákladů a testy (viz níže). Teprve pak připojit adaptér podle bodu 1.

## 7. Dotčené soubory (návrh)

- Nový: `server/src/platform/assets/ImageProvider.ts` (port), `server/src/platform/assets/CoverAssetRepository.ts`, `server/src/platform/assets/coverPrompt.ts`, `server/src/platform/assets/coverBudget.ts`.
- Změna: `server/src/routes/projects.ts` (nové routy a `coverAssetId` v odpovědi), `server/src/platform/projects/SaaSProjectRepository.ts` (pole `coverAssetId`), `server/src/platform/storage/...` (kolekce `projectCoverAssets`, migrace jen pokud je nutný nový index).
- Frontend: `Frontend-ux-redesign/src/components/projects/CoverGeneratorDialog.tsx` (náhled přes job, styly, regenerace), `src/services/backendApi.ts` (klient cover endpointů), `src/types/index.ts`.
- Odstranit: SVG generátor v `CoverGeneratorDialog.tsx` (`buildCoverSvg`, `STYLE_PRESETS`), pokud nebude ponechán jako explicitně označený placeholder.

## 8. Testy (návrh)

- Prompt: stejný projekt → stejný prompt a `promptHash`; `null` pole se nevypisují.
- Validace bajtů: neplatné magic bytes, nadměrná velikost → job `failed`, žádný asset.
- Izolace: projekt A nevidí asset projektu B (404).
- Persistence: asset přežije restart (nová instance repozitáře nad stejným storage). Běžící job → `interrupted`, neopakuje se.
- Regenerace: nový `assetId`, předchozí zůstává, reference se přepne jen po úspěchu.
- Limity: překročení denního limitu → odmítnutí bez volání providera.
- Provider `none` → `failed` s `not_configured`, žádné volání.

## 9. Otevřené otázky pro vlastníka

1. Který obrazový backend je povolen: lokální model, nebo cloudový provider? Pravidlo „jen Ollama“ musí být změněno explicitně.
2. Podporuje lokální Ollama generování obrazů? (ověření před rozhodnutím)
3. Limity: kolik coverů na projekt a na den, celkový denní rozpočet?
4. Má cover být součástí exportu projektu do Studia, nebo jen zobrazení v UI?

---

## Local Image Generation – PRELIMINARY / BLOCKED

**Stav: předběžná analýza, nikoliv schválená architektura.** Model nebyl definitivně vybrán. Kompatibilita CUDA/PyTorch nebyla prakticky ověřena. Instalace nebyla schválena ani provedena. Žádné obrázky nebyly vygenerovány. Implementace v Roblox AI Studio nebyla zahájena.

Kandidát: **ComfyUI** se **stylizovaným Stable Diffusion 1.5** (licence konkrétního checkpointu není ověřena). Doporučené Python prostředí: **3.11 nebo 3.12** v dedikovaném venv. Python 3.15 je pro PyTorch CUDA příliš nový a neověřený.

### Výsledky hardwarového preflightu (read-only, 2026-12-14)

| Položka | Zjištěno                                                                                                              |
| ------- | --------------------------------------------------------------------------------------------------------------------- |
| OS      | Windows 11 Pro, build 26300, 64-bit                                                                                   |
| CPU     | Intel Core i5-9300H, 4 jádra / 8 vláken                                                                               |
| GPU     | NVIDIA GeForce GTX 1660 Ti with Max-Q, compute capability 7.5 (Turing)                                                |
| VRAM    | 6 GB (6144 MiB), 5501 MiB volných při měření                                                                          |
| RAM     | 15,8 GB celkem, **3,8 GB volných** při měření                                                                         |
| Ovladač | NVIDIA 621.47                                                                                                         |
| CUDA    | Driver podporuje CUDA 13.5. **CUDA Toolkit (`nvcc`) nainstalovaný není.** Pro ComfyUI stačí runtime v PyTorch wheelu. |
| Disk C: | 475,3 GB celkem, **9,1 GB volných**                                                                                   |
| Disk F: | 238,5 GB celkem, **9,5 GB volných**                                                                                   |
| Python  | 3.15.2 (výchozí), 3.14, 3.13, 3.11.15 (přes `uv`)                                                                     |
| ComfyUI | **Nenalezeno** na 9 známých cestách na C:, na F: podle názvu také ne. API na `127.0.0.1:8188` neodpovídá.             |

Omezení průzkumu: kontrola jiných generátorů nebyla úplná. Prohledány byly jen známé cesty a F: podle názvu.

### Předběžné hodnocení modelů (neověřeno měřením)

| Model                  | Odhad VRAM    | Odhad disku | Vhodnost                    | Licence                                   |
| ---------------------- | ------------- | ----------- | --------------------------- | ----------------------------------------- |
| FLUX.1 schnell         | ~12 GB+       | vysoký      | nevhodný pro 6 GB           | Apache 2.0                                |
| SDXL base (fp16)       | ~7 GB+        | ~7 GB       | na hranici, offload, pomalé | CreativeML OpenRAIL++-M                   |
| SD 3.5 Medium          | ~5–6 GB (fp8) | ~5 GB       | těsné                       | Stability Community (příjmové omezení)    |
| **SD 1.5 stylizovaný** | ~3–4 GB       | ~2 GB       | **nejvhodnější kandidát**   | CreativeML OpenRAIL-M (u finetunu ověřit) |

Odhady VRAM a disku jsou předpoklady, nikoli naměřené hodnoty.

### Překážky

1. **Místo na disku (blokující).** Na C: i F: je ~9 GB volných. ComfyUI s PyTorch CUDA a checkpoint vyžadují nejméně 15 GB. Mazání dat neprovedeno.
2. **RAM.** Při 3,8 GB volných je generování nestabilní. Doporučeno spouštět se zavřenými aplikacemi.
3. **Kompatibilita GPU a PyTorch (neověřeno).** Turing (compute 7.5) a wheel pro CUDA musí být ověřeny před instalací. Python 3.15 nelze použít.
4. **Model a licence (nerozhodnuto).** Checkpoint není vybrán a jeho licence není zkontrolována.
5. **Schválení instalace (chybí).** Nic se neinstalovalo.

### Podmínky pro obnovení práce

1. Nejméně **15 GB volného místa na jednom disku** (akce vlastníka; nic se nemaže automaticky).
2. **Ověření kompatibility GPU a PyTorch** (wheel pro CUDA, compute 7.5, Python 3.11/3.12).
3. **Výběr modelu a kontrola licence** konkrétního checkpointu.
4. **Výslovné schválení instalace** ComfyUI do samostatného venv, spuštění jen na `127.0.0.1:8188`.
5. **Jeden měřený test generování** (např. 912×512, pevný prompt): čas, špička VRAM, velikost PNG.

Až po splnění podmínek 1–5 je možné rozhodnout o architektuře. Návrh v sekcích 3 a 4 výše zůstává návrhem a nebyl schválen.

### Poznámka k rozsahu změny

Tato úprava je **pouze dokumentační**. Nebyl změněn žádný zdrojový kód, konfigurace, databázové schéma ani systémové nastavení. Nebyla vytvořena žádná další dokumentace. Nic nebylo nainstalováno ani vygenerováno.
