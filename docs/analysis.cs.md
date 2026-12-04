# Analýza benchmarku


## 1. Prostředí

| | |
| --- | --- |
| Stroj | Intel i9-13900KF (32 vláken), 34 GB RAM, Windows 11, Docker Desktop |
| Databázové kontejnery | každý 4 CPU / 8 GB, vždy běží jen jedna databáze |
| Image | PostgreSQL 17.5, ClickHouse 25.3, Elasticsearch 8.17.4, Cassandra 5.0.4 |
| Dataset | `benchmark-1m`: 1 M dokumentů, 3 M oprávnění, 10 k uživatelů, 1 k skupin (generátor v2, seed 42) |
| Runner | sdílený runner, commit `3a83e03`, výchozí volby: teplá vyhledávání 3 × 30 požadavků po 5 zahřívacích, 20 vzorků na zápis, 1 studený běh, S10 s 10/50/100 klienty po dobu 10 s |
| API | 4 procesy API a 4 vlákna generující zátěž |
| Datum | 2026-11-15, všechny čtyři běhy během 35 minut |

Běhy používaly stejný runner, generátor, dataset i volby, takže je `bench:compare`
vyhodnotí jako srovnatelné. Všechny čtyři jsou označeny jako pořízené z pracovního
stromu s necommitnutými změnami: hooky pro Elasticsearch a výsledky byly commitnuty
až dodatečně (`c217de3`). Spuštěna byla pouze čtecí varianta PostgreSQL (`postgres`);
hybridní varianta byla měřena jen na notebooku (sekce 3.1).

Všechny časy jsou měřeny uvnitř API (`Server-Timing`: adaptér + databáze), pokud
tabulka neuvádí „klient“, což zahrnuje i HTTP.

## 2. Výsledky

### Import a úložiště

| | PostgreSQL | ClickHouse | Elasticsearch | Cassandra |
| --- | ---: | ---: | ---: | ---: |
| Import, 1 M dokumentů | 11.4 s | 10.7 s | 16.8 s | 141.8 s |
| Úložiště | 1.24 GB | **0.23 GB** | 0.63 GB | 0.40 GB |

Velikost úložiště je údaj, který hlásí každá databáze sama: přesné velikosti pro
PostgreSQL (`pg_total_relation_size`), ClickHouse (`system.parts`) a Elasticsearch
(`_stats`), pro Cassandru `nodetool tablestats`.

### Vyhledávání, první stránka po 100 (p50 / p95, ms)

| Scénář | PostgreSQL | ClickHouse | Elasticsearch | Cassandra |
| --- | ---: | ---: | ---: | ---: |
| S1 typický uživatel | **1.11 / 1.80** | 7.48 / 9.39 | 6.98 / 8.25 | 75.2 / 129 |
| S2 náročný uživatel (31 skupin) | **2.32 / 3.03** | 26.8 / 31.6 | 4.89 / 6.92 | 137 / 157 |
| S3 jen celofiremní skupina | **1.10 / 2.01** | 6.27 / 8.35 | 5.36 / 8.37 | 61.4 / 116 |
| S4 prázdný uživatel | **0.45 / 0.78** | 4.26 / 5.64 | 2.74 / 4.03 | 49.4 / 112 |
| S5 náročný uživatel, hluboká stránka | **2.40 / 3.19** | 26.3 / 29.1 | 9.53 / 11.2 | 132 / 145 |
| S6a celofiremní skupina | **0.93 / 1.48** | 4.09 / 4.79 | 3.28 / 4.28 | 60.7 / 107 |
| S6b největší běžná skupina | **0.84 / 1.57** | 3.36 / 4.51 | 2.83 / 6.31 | 60.0 / 116 |
| S1 / S2 po restartu (jeden požadavek) | 7.0 / 3.9 | 23.5 / 33.2 | 86.6 / 23.9 | 233 / 972 |

### Změny (p50, ms)

| Scénář | PostgreSQL | ClickHouse | Elasticsearch | Cassandra |
| --- | ---: | ---: | ---: | ---: |
| S7 přidání / odebrání oprávnění | 2.5 / 2.6 | 6.1 / 6.5 | 939 / 956 | 2.6 / 2.8 |
| S7 odebrané oprávnění zmizí z vyhledávání po | **3.5** | 10.0 | 961 | 53.4 |
| S8 přidání / odebrání 3 členství | 3.7 / 3.7 | 7.7 / 6.9 | 10.0 / 9.9 | 3.1 / 3.4 |
| S8 odebraná členství zmizí z vyhledávání po | **4.6** | 11.9 | 13.4 | 55.4 |
| S11 čtení / úprava metadat | 0.4 / 2.4 | 8.5 / 14.6 | 1.1 / 1.4 | 0.6 / 4.4 |

Časy „zmizí z vyhledávání po“ zahrnují obousměrnou komunikaci s API jak pro
změnu, tak pro vyhledávání, které ji potvrzuje.

### Zátěž

| Scénář | PostgreSQL | ClickHouse | Elasticsearch | Cassandra |
| --- | ---: | ---: | ---: | ---: |
| S9 ingest, jeden sekvenční zapisovatel | 240 dok./s | 118 dok./s | 1.1 dok./s | **304 dok./s** |
| S10 10 klientů: vyhledávání/s, klientské p95 | **3 964/s, 4 ms** | 204/s, 148 ms | 838/s, 55 ms | 41/s, 458 ms |
| S10 100 klientů: vyhledávání/s, klientské p95 | **2 512/s, 96 ms** | 103/s, 2.3 s | 1 552/s, 99 ms | 42/s, 4.1 s |
| S10 100 klientů za běhu ingestu | **2 388/s, 97 ms** | 93/s, 2.5 s | 1 590/s, 94 ms | 42/s, 4.3 s |

V žádném scénáři neselhal ani jeden požadavek.

## 3. Zjištění pro jednotlivé databáze

Všechny čtyři adaptéry ukládají invertovaný index z principála na ID dokumentů
a skupiny uživatele rozlišují až v době dotazu (fan-out při čtení, ADR-1 a ADR-3).
Liší se hlavně v tom, **jak se sestavuje stránka**, a to vysvětluje většinu
výsledků.

### 3.1 PostgreSQL


- **Nejrychlejší vyhledávání ve všech scénářích**, i pro náročného uživatele,
  hlubokou stránku a celofiremní skupinu. Jediný SQL příkaz načte pro každou
  skupinu nejvýše `limit` položek indexu (`LATERAL ... LIMIT`) a sloučí je přímo
  v databázi, takže se stránka s velikostí skupiny nezpomaluje.
- **Nejrychlejší odebrání oprávnění** (3.5 ms, než vyhledávání přestane dokument
  zobrazovat): index je ve stejné transakci jako oprávnění.
- **Nejvyšší souběžnost:** přibližně 4 000 vyhledávání/s při 10 klientech.
  Propustnost při 100 klientech klesá (2 500/s); zda byly limitem 4 CPU
  PostgreSQL, nebo procesy API, se na tomto stroji neměřilo.
- **Největší úložiště** (1.24 GB): metadata jsou nekomprimovaný `jsonb` a ACL má
  dva indexy, jeden pro každý směr.
- **Hybridní varianta** (`postgres-fanout-write`, měřeno jen na notebooku):
  asi o 30 % rychlejší pro náročného uživatele, ale 2.75× větší úložiště,
  2× delší import a pomalejší odebírání členství. S těmito daty se nevyplatí.
- **Hlavní riziko:** jde o jediný server. 1.4 B dokumentů se musí vejít na jeden
  uzel, jinak je potřeba další vrstva shardingu, která nebyla testována.

### 3.2 ClickHouse


- **Nejmenší úložiště** (0.23 GB, 5× méně než PostgreSQL) a **nejrychlejší
  import** díky sloupcové kompresi.
- **Vyhledávání je 4–12× pomalejší než v PostgreSQL** a nejpomalejším případem je
  náročný uživatel (27 ms). Neexistuje aktualizace na místě, takže oprávnění
  a členství jsou řádky `ReplacingMergeTree` čtené s `FINAL`, aby se skryly
  nahrazené a smazané řádky. Toto slučování probíhá při každém vyhledávání
  a je pravděpodobně hlavním nákladem; profilováno to nebylo.
- **Slabá souběžnost:** přibližně 100–200 vyhledávání/s, s klientským p95 nad 2 s
  při 100 klientech. ClickHouse je stavěný na málo velkých analytických dotazů,
  ne na mnoho malých.
- **Zápisy** jsou vložení novějších verzí řádků a jsou viditelné pro další
  vyhledávání (10 ms).
- **Hodí se** pro zátěž s obrovskými objemy a malým počtem čtenářů, jako jsou
  audity nebo reporty, spíše než pro interaktivní vyhledávání pro jednotlivé
  uživatele.

### 3.3 Elasticsearch


- **Druhé nejrychlejší vyhledávání** a **nejmenší citlivost na počet skupin**:
  celý uživatel je jeden dotaz `terms` a řazení indexu podle DID umožňuje Lucene
  skončit po jedné stránce. Náročný uživatel (4.9 ms) je rychlejší než typický
  (7.0 ms).
- **Škáluje s počtem klientů:** 840 vyhledávání/s při 10 klientech, 1 550/s při
  100, s klientským p95 pod 100 ms.
- **Zápisy trvají asi 1 s (S7) a ingest zvládá asi 1 dokument/s (S9).** Jde
  o nastavení, ne o pevný limit. Adaptér zapisuje s `refresh=wait_for`
  (`ES_REFRESH`, zaznamenáno ve výsledcích), takže každý zápis čeká na další
  obnovení indexu, které ve výchozím nastavení probíhá jednou za sekundu. Získá
  se tím „viditelné ve vyhledávání v okamžiku, kdy požadavek skončí“. Alternativa
  (`ES_REFRESH=false`) by zápisy zrychlila, ale odebrané oprávnění by zůstalo
  vyhledatelné až po dobu intervalu obnovení. To je kompromis z ADR-4 v jediném
  nastavení; běh s `ES_REFRESH=false` by ho vyčíslil.
- **Úložiště** 0.63 GB: metadata jsou uložená, ale neindexovaná (`dynamic: false`).
  Filtrování podle metadat by vyžadovalo změny mapování a více úložiště.
- **OpenSearch** používá stejný adaptér a na notebooku byl s Elasticsearch
  přibližně vyrovnaný. Má soubor s hooky, ale z tohoto běhu nemá výsledek.

### 3.4 Cassandra


- **Nejrychlejší zápisy a ingest** (304 dokumentů/s, změny oprávnění 2.6 ms).
- **Vyhledávání je 50–110× pomalejší než v PostgreSQL** (49–137 ms) a souběžnost
  zůstává kolem 40 vyhledávání/s bez ohledu na počet klientů. Cassandra neumí
  řadit ani spojovat napříč partitions, takže adaptér načte partitions uživatele
  a pak je sloučí a seřadí v Node.js. Tato práce probíhá při každém vyhledávání
  v API, ne v databázi.
- **Odebrání oprávnění** se ve vyhledávání projeví asi po 55 ms.
- **Nejpomalejší import** (142 s pro 1 M). Existuje běh s 10 M, ale na jiném
  notebooku (AMD Ryzen 7 5825U, import 66–84 min), takže jej nelze srovnávat
  se zbytkem.
- **Hodí se** pro tento dotaz jen spolu se samostatným vyhledávacím indexem;
  to odpovídá závěru vlastníka.

## 4. Průřezové závěry

1. **Přístupový model je důležitější než databáze.** Všechny čtyři ukládají
   `principál → dokumenty`. Vítězi jsou ty dvě, které nechají databázi stránku
   sloučit a oříznout samotnou: PostgreSQL pomocí `LATERAL ... LIMIT`,
   Elasticsearch pomocí řazení indexu a předčasného ukončení. Poražení slučují
   v aplikaci (Cassandra) nebo musí při každém čtení deduplikovat verze řádků
   (ClickHouse `FINAL`).
2. **Rychlost odebrání oprávnění se liší o dva řády**: PostgreSQL 3.5 ms,
   ClickHouse 10 ms, Cassandra 55 ms, Elasticsearch ~1 s. U oprávnění jde
   o bezpečnostní vlastnost, takže klientův požadavek na lhůtu odebrání
   (otevřená otázka) může některou databázi vyřadit.
3. **Úložiště zvýhodňuje komprimující databáze**: ClickHouse 0.23 GB, Cassandra
   0.40 GB, Elasticsearch 0.63 GB, PostgreSQL 1.24 GB. Naivní lineární projekce
   na 1.4 B dokumentů dává zhruba 0.3 / 0.6 / 0.9 / 1.7 TB. Jde jen o hrubé
   vodítko, protože hloubka indexů i komprese se s velikostí mění.
4. **Velké skupiny stránku nezpomalují.** Největší běžná skupina (S6b,
   289 k dokumentů) je ve všech databázích stejně rychlá jako celofiremní skupina
   (S6a, 20 k dokumentů), protože žádný adaptér nečte pro jednu stránku všechna
   oprávnění skupiny. Náklad, který roste, je počet skupin na uživatele (S2),
   s výjimkou Elasticsearch, kde je celý uživatel jeden dotaz.

## 5. Předběžné doporučení

**PostgreSQL s fan-outem při čtení** je nejlepším kandidátem ve všem, co bylo
měřeno: vyhledávání, odebrání oprávnění i souběžnost, a to s nejjednodušším
provozem. **Elasticsearch** je nejsilnější alternativou, pokud klient potřebuje
vyhledávání v metadatech nebo horizontální škálování a dokáže akceptovat
zpoždění obnovení u změn oprávnění.

Co by to ještě mohlo změnit:

- **Škála:** PostgreSQL je jeden uzel. Pokud běhy s 10 M a 100 M ukážou zhoršení,
  nebo se 1.4 B nevejde na jeden server, stane se rozhodujícím sharding
  Elasticsearch.
- **Požadavky:** řazení nebo filtrování podle metadat rozbíjí stránku řazenou
  podle DID v PostgreSQL (ADR-5) a zvýhodňuje Elasticsearch.
- **Reálná data:** jiné rozložení u klienta (skupiny na uživatele, velikosti
  skupin) posouvá náklady na skupinu.

ClickHouse se hodí pro archivní a analytické použití, ne pro interaktivní
vyhledávání. Cassandra se hodí jen jako úložiště pro zápisy za samostatným
vyhledávacím indexem.

## 6. Ohrožení validity

- **Jedna velikost datasetu (1 M) a jeden běh na databázi.** Nic z toho nebylo
  na sdíleném stroji měřeno při 10 M a více.
- **Syntetická data:** počty oprávnění, velikosti skupin a rozložení jsou
  předpoklady generátoru, ne údaje od klienta.
- **Windows a Docker Desktop:** databáze běží ve VM se síťovou vrstvou Dockeru
  mezi API a databází. Zejména S10 tím může být omezen spíše než databází;
  na notebooku využíval PostgreSQL při 100 klientech jen 1.3 ze svých 4 CPU.
- **Kvalita adaptérů se liší:** každý vlastník ladil svůj vlastní adaptér.
  Výsledek odráží databázi *i* to, jak dobře ji adaptér využívá (viz nastavení
  obnovení u Elasticsearch a řazení na straně aplikace u Cassandry).
- **Jeden uzel pro každou databázi.** Cassandra i Elasticsearch jsou navrženy
  pro clustery a jejich silné stránky, distribuce a replikace, nebyly
  vyzkoušeny.

## 7. Otázky pro zadavatele:

Pro potřeby předmětu bychom potřebovali více informací o vašem systému. Hlavně nás zajímá 
architektura systému, tedy:

- Jak přesně jsou uložena ACL
  - Odkud se ACL berou --> ACL jsou definované přístupem na spis. Představte si velký úřad, který vede spisy, třeba stavební řízení (jedná žádost o stavební povolení = jeden spis). Každý spis obsahuje sadu dokumentů. Buď existuje přístup na celý spis = na všechny dokumenty je stejný. Nebo se mohou řídit přístupy na jednotlivý dokument v každém spisu.
  - Jsou synchronizované s nějakým jiným systémem --> Ano. Nad nimi je vždy nějaká aplikace, která udržuje jednotlivá ACL, resp. nastavuje je.
- S čím je DB propojená
  - Jaké systémy z ní čtou --> zjednodušeně je možné napsat, že jsou to agendové systémy. Nechci moc uvádět do vaší práce konkrétní úřad. Poku je to možné, tak uvádějte statní správu nebo úřad státní správy.
  - Jaké systémy do ní zapisují --> viz výše. Je jich do 10 a týkají se jednoltivých agend úřadu.
- Jak byste zhodnotil citlivost různých dat v systému
  - Je citlivý už samotný název nebo metadata dokumentu --> Berte to tak, že se jedná o citlivé údaje. Nicméně to nemá vliv na to technické řešení.
- Hodně by nám pomohl nějaký diagram, máte něco takového