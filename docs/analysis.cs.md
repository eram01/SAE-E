# Analýza benchmarku

Příkazy, kterými se zakládají objekty každé databáze, a dotaz, který každá
databáze provádí, jsou v [`schema.cs.md`](schema.cs.md).

## 1. Prostředí

| | Běh 1 M | Běh 10 M |
| --- | --- | --- |
| Stroj | Intel i9-13900KF (32 vláken), 34 GB RAM, Windows 11, Docker Desktop | stejný |
| Databázové kontejnery | každý 4 CPU / 8 GB | **každý 8 CPU / 16 GB** |
| Nastavení databází odvozená od kontejneru | PG `shared_buffers` 2 GB, ES heap 4 GB, CH `max_threads` 4 | PG 4 GB, ES 8 GB, CH 8 |
| Dataset | `benchmark-1m`: 1 M dokumentů, 3 M oprávnění, 10 k uživatelů, 1 k skupin | `benchmark-10m`: 10 M dokumentů, 30 M oprávnění, 50 k uživatelů, 5 k skupin |
| Největší běžná skupina (S6b) | 289 k dokumentů | 2.4 M dokumentů |
| Celofiremní skupina (S6a) | 2 % dokumentů (20 k) | 2 % dokumentů (200 k) |
| Commit runneru | `3a83e03` | `2f5bb86` |
| Datum | 2026-11-15, všechny čtyři běhy během 35 minut | 2026-11-20, všechny čtyři běhy mezi 12:18 a 13:04 |

Společné pro oba běhy: generátor v2, seed 42; PostgreSQL 17.5, ClickHouse 25.3,
Elasticsearch 8.17.4, Cassandra 5.0.4; vždy běží jen jedna databáze; výchozí
volby runneru (teplá vyhledávání 3 × 30 požadavků po 5 zahřívacích, 20 vzorků
na zápis, 1 studený běh, S10 s 10/50/100 klienty po dobu 10 s); 4 procesy API
a 4 vlákna generující zátěž.

**Běh s 10 M změnil dvě věci najednou:** desetkrát více dat a dvojnásobek CPU
a paměti pro každou databázi (zadavatel požádal o větší výpočetní výkon). Rozdíl
mezi běhy proto může mít kteroukoli z těchto příčin. Pokud výsledek zůstal stejný
nebo se zhoršil navzdory většímu výkonu, je pravděpodobnou příčinou velikost dat;
pokud se zlepšil, je jí větší výkon.

V běhu s 10 M běžel PostgreSQL z čistého pracovního stromu; ClickHouse,
Elasticsearch a Cassandra jsou označeny jako pořízené z pracovního stromu
s necommitnutými změnami (v běhu s 1 M to platilo pro všechny čtyři). Spuštěna
byla pouze čtecí varianta PostgreSQL (`postgres`); hybridní varianta byla měřena
jen na notebooku (sekce 3.1).

Všechny časy jsou měřeny uvnitř API (`Server-Timing`: adaptér + databáze), pokud
tabulka neuvádí „klient“, což zahrnuje i HTTP.

## 2. Výsledky pro 10 M

### Import a úložiště

| | PostgreSQL | ClickHouse | Elasticsearch | Cassandra |
| --- | ---: | ---: | ---: | ---: |
| Import, 10 M dokumentů | 130 s | **108 s** | 228 s | 1 390 s (23 min) |
| Úložiště | 12.42 GB | **2.38 GB** | 3.23 GB | 4.57 GB |

Velikost úložiště je údaj, který hlásí každá databáze sama: přesné velikosti pro
PostgreSQL (`pg_total_relation_size`), ClickHouse (`system.parts`) a Elasticsearch
(`_stats`, primární shardy, po force-merge na jeden segment), pro Cassandru
`nodetool tablestats`.

### Vyhledávání, první stránka po 100 (p50 / p95, ms)

| Scénář | PostgreSQL | ClickHouse | Elasticsearch | Cassandra |
| --- | ---: | ---: | ---: | ---: |
| S1 typický uživatel | **1.97 / 3.00** | 7.88 / 9.84 | 6.43 / 9.35 | 76.2 / 121 |
| S2 náročný uživatel (31 skupin) | **1.85 / 3.10** | 26.9 / 30.0 | 4.78 / 6.78 | 176 / 206 |
| S3 jen celofiremní skupina | **1.28 / 2.22** | 7.41 / 9.95 | 4.56 / 5.73 | 63.1 / 96.9 |
| S4 prázdný uživatel | **0.43 / 0.76** | 5.17 / 6.07 | 2.32 / 3.24 | 49.5 / 92.2 |
| S5 náročný uživatel, hluboká stránka | **2.54 / 3.17** | 28.9 / 33.4 | 39.4 / 42.2 | 158 / 185 |
| S6a celofiremní skupina | **0.89 / 2.20** | 3.94 / 5.13 | 3.13 / 4.51 | 61.3 / 81.4 |
| S6b největší běžná skupina | **0.94 / 1.42** | 3.46 / 4.93 | 2.98 / 4.44 | 61.4 / 84.5 |
| S1 / S2 / S5 po restartu (jeden požadavek) | 7.6 / 4.1 / 3.7 | 21.1 / 38.0 / 29.1 | 118 / 28.3 / 236 | 270 / 659 / 201 |

### Změny (p50, ms)

| Scénář | PostgreSQL | ClickHouse | Elasticsearch | Cassandra |
| --- | ---: | ---: | ---: | ---: |
| S7 přidání / odebrání oprávnění | 3.7 / 3.7 | 6.2 / 6.4 | 936 / 935 | 2.4 / 2.8 |
| S7 odebrané oprávnění zmizí z vyhledávání po | **4.6** | 10.0 | 938 | 53.1 |
| S8 přidání / odebrání 3 členství | 5.0 / 4.9 | 7.4 / 7.1 | 12.6 / 12.9 | 3.2 / 3.3 |
| S8 odebraná členství zmizí z vyhledávání po | **5.8** | 12.9 | 16.3 | 54.6 |
| S11 čtení / úprava metadat | 0.7 / 3.8 | 8.8 / 15.3 | 1.1 / 1.3 | 0.6 / 4.4 |

Časy „zmizí z vyhledávání po“ zahrnují obousměrnou komunikaci s API jak pro
změnu, tak pro vyhledávání, které ji potvrzuje.

### Zátěž

| Scénář | PostgreSQL | ClickHouse | Elasticsearch | Cassandra |
| --- | ---: | ---: | ---: | ---: |
| S9 ingest, jeden sekvenční zapisovatel | 182 dok./s | 118 dok./s | 1.2 dok./s | **386 dok./s** |
| S10 10 klientů: vyhledávání/s, klientské p95 | **4 047/s, 4 ms** | 452/s, 55 ms | 730/s, 61 ms | 43/s, 484 ms |
| S10 100 klientů: vyhledávání/s, klientské p95 | **5 009/s, 31 ms** | 214/s, 1.1 s | 654/s, 294 ms | 51/s, 3.6 s |
| S10 100 klientů za běhu ingestu | **4 997/s, 30 ms** | 205/s, 1.1 s | 600/s, 311 ms | 49/s, 3.4 s |

V žádném scénáři neselhal ani jeden požadavek.

### 2.1 Od 1 M k 10 M

Poměr 10 M ÷ 1 M (data ×10, výkon ×2). Hodnota pod 1 znamená, že při 10 M je
výsledek rychlejší nebo menší.

| | PostgreSQL | ClickHouse | Elasticsearch | Cassandra |
| --- | ---: | ---: | ---: | ---: |
| Doba importu | 11.4× | 10.0× | **13.6×** | 9.8× |
| Úložiště | 10.0× | 10.2× | **5.1×** | 11.5× |
| S1 typický uživatel, p50 | 1.8× (1.1 → 2.0 ms) | 1.05× | 0.92× | 1.01× |
| S2 náročný uživatel, p50 | 0.80× | 1.00× | 0.98× | 1.28× |
| S5 hluboká stránka, p50 | 1.06× | 1.10× | **4.1×** (9.5 → 39 ms) | 1.20× |
| S7 viditelnost odebrání oprávnění | 1.3× (3.5 → 4.6 ms) | 1.00× | 0.98× | 0.99× |
| S9 propustnost ingestu | 0.76× | 1.00× | 1.1× | 1.27× |
| S10 propustnost, 10 klientů | 1.02× | 2.2× | 0.87× | 1.05× |
| S10 propustnost, 100 klientů | **2.0×** | 2.1× | **0.42×** | 1.21× |

Co z toho vyplývá:

- **Latence jednotlivého vyhledávání s objemem dat nerostla** v PostgreSQL,
  ClickHouse ani Elasticsearch a v Cassandře vzrostla nejvýše o 30 %. Jedinou
  výjimkou je hluboká stránka v Elasticsearch (S5), která se zpomalila 4×.
  Stránky se stále ořezávají včas, takže stránka není dražší jen proto, že
  uživatel vidí více dokumentů. Typický uživatel v PostgreSQL (S1) je pomalejší
  pravděpodobně proto, že nyní vidí zhruba dvakrát více dokumentů (10× více
  dokumentů, 5× více uživatelů), ale stále jde o 2 ms.
- **Doba importu a úložiště rostou lineárně** (zhruba 10×) u PostgreSQL,
  ClickHouse a Cassandry. Elasticsearch se vymyká v obou směrech: import rostl
  rychleji než data (13.6×, pravděpodobným nákladem je závěrečný force-merge na
  jeden segment) a úložiště vzrostlo jen 5×.
- **Větší počet CPU se u PostgreSQL a ClickHouse vyplatil v souběžnosti**: oba
  při 100 klientech zdvojnásobily propustnost. **Elasticsearch při 100 klientech
  ztratil více než polovinu propustnosti navzdory dvojnásobku CPU i heapu**
  a zpomalení je vidět uvnitř `Server-Timing` v API (p50 při 50 klientech
  21 → 70 ms), jde tedy o databázi, ne o vrstvu HTTP. Cassandra se téměř
  nepohnula, což odpovídá úzkému hrdlu ve slučování v Node.js v API, ne
  v databázi.

## 3. Zjištění pro jednotlivé databáze

Všechny čtyři adaptéry ukládají invertovaný index z principála na ID dokumentů
a skupiny uživatele rozlišují až v době dotazu (fan-out při čtení, ADR-1 a ADR-3).
Liší se hlavně v tom, **jak se sestavuje stránka**, a to vysvětluje většinu
výsledků.

### 3.1 PostgreSQL

- **Nejrychlejší vyhledávání ve všech scénářích při obou velikostech**, i pro
  náročného uživatele, hlubokou stránku a celofiremní skupinu (0.4–2.5 ms při
  10 M). Jediný SQL příkaz načte pro každou skupinu nejvýše `limit` položek indexu
  (`LATERAL ... LIMIT`) a sloučí je přímo v databázi, takže se stránka
  nezpomaluje s velikostí skupiny ani s objemem dat: největší skupina má nyní
  2.4 M dokumentů a stále trvá méně než 1 ms.
- **Nejrychlejší odebrání oprávnění** (4.6 ms, než vyhledávání přestane dokument
  zobrazovat, 3.5 ms při 1 M): index je ve stejné transakci jako oprávnění.
- **Nejvyšší souběžnost, která škáluje s CPU:** přibližně 4 000 vyhledávání/s při
  10 klientech a 5 000/s při 50–100 klientech, s klientským p95 31 ms při
  100 klientech. Při 1 M a 4 CPU klesla propustnost při 100 klientech na
  2 500/s; zdvojnásobení CPU ji zdvojnásobilo, limitem tedy tehdy bylo CPU
  databáze. Mezi 50 a 100 klienty je nyní propustnost stejná; zda jsou novým
  limitem 4 procesy API, se neměřilo.
- **Zápisy se s velikostí mírně zpomalily:** změny oprávnění 2.5 → 3.7 ms,
  úprava metadat 2.4 → 3.8 ms, ingest 240 → 182 dokumentů/s. Indexy jsou
  desetkrát větší, takže každé vložení udržuje hlubší B-strom.
- **Největší úložiště** (12.4 GB, 5× více než ClickHouse): metadata jsou
  nekomprimovaný `jsonb` (samotná tabulka dokumentů zabírá 8.4 GB z 12.4 GB)
  a ACL má dva indexy, jeden pro každý směr. Při 10 M se data stále téměř vejdou
  do 16 GB paměti kontejneru.
- **Hybridní varianta** (`postgres-fanout-write`, měřeno jen na notebooku a jen
  při 1 M): asi o 30 % rychlejší pro náročného uživatele, ale 2.75× větší
  úložiště, 2× delší import a pomalejší odebírání členství. S těmito daty se
  nevyplatí.
- **Hlavní riziko:** jde o jediný server. Lineární projekce dává přibližně
  1.7 TB pro 1.4 B dokumentů, které se musí vejít na jeden uzel, jinak je
  potřeba další vrstva shardingu, která nebyla testována.

### 3.2 ClickHouse

- **Nejmenší úložiště** (2.38 GB, 5× méně než PostgreSQL) a **nejrychlejší
  import** (108 s) díky sloupcové kompresi. Obojí roste lineárně.
- **Latence vyhledávání se s objemem dat nemění** (S1 7.5 → 7.9 ms, S2
  26.8 → 26.9 ms), ale je stále 4–15× vyšší než v PostgreSQL a nejpomalejším
  případem je náročný uživatel (27 ms). Část této stability může pocházet ze
  zvýšení `max_threads` ze 4 na 8, díky kterému může jeden dotaz využít více
  jader. Neexistuje aktualizace na místě, takže oprávnění a členství jsou řádky
  `ReplacingMergeTree` čtené s `FINAL`, aby se skryly nahrazené a smazané řádky.
  Toto slučování probíhá při každém vyhledávání a je pravděpodobně hlavním
  nákladem; profilováno to nebylo.
- **Souběžnost se s CPU zdvojnásobila, ale je stále slabá:** 450 vyhledávání/s
  při 10 klientech a přibližně 200/s s klientským p95 nad 1 s při 50–100
  klientech. S přibývajícími klienty propustnost klesá, protože ClickHouse je
  stavěný na málo velkých analytických dotazů, ne na mnoho malých.
- **Zápisy** jsou vložení novějších verzí řádků a jsou viditelné pro další
  vyhledávání (10 ms), beze změny oproti 1 M.
- **Hodí se** pro zátěž s obrovskými objemy a malým počtem čtenářů, jako jsou
  audity nebo reporty, spíše než pro interaktivní vyhledávání pro jednotlivé
  uživatele.

### 3.3 Elasticsearch

- **Druhé nejrychlejší jednotlivé vyhledávání** a **nejmenší citlivost na počet
  skupin**: celý uživatel je jeden dotaz `terms` a řazení indexu podle DID
  umožňuje Lucene skončit po jedné stránce. Náročný uživatel (4.8 ms) je
  rychlejší než typický (6.4 ms) a časy první stránky se oproti 1 M nezměnily.
- **Hluboká stránka se zpomalila 4×** (S5 9.5 → 39 ms a 236 ms hned po
  restartu). Dosažení stránky na 90 % DID znamená přeskočit větší část každého
  posting listu a ty jsou desetkrát delší. Jde o první scénář vyhledávání
  v kterékoli databázi, který zřetelně roste s objemem dat.
- **Souběžnost se s velikostí zhoršila, i přes dvojnásobný výkon:** 1 550
  vyhledávání/s při 100 klientech při 1 M, 650/s při 10 M, s klientským p95
  rostoucím z 99 na 294 ms. Index má jediný shard, takže každý dotaz běží
  v jednom vlákně nad desetkrát větším indexem. Při 1 M se Elasticsearch při
  100 klientech blížil PostgreSQL (1 550 vs 2 500/s); při 10 M zvládá
  PostgreSQL 7.7× více.
- **Zápisy trvají asi 1 s (S7) a ingest zvládá asi 1 dokument/s (S9),** stejně
  jako při 1 M. Jde o nastavení, ne o pevný limit. Adaptér zapisuje
  s `refresh=wait_for` (`ES_REFRESH`, zaznamenáno ve výsledcích), takže každý
  zápis čeká na další obnovení indexu, které ve výchozím nastavení probíhá jednou
  za sekundu. Získá se tím „viditelné ve vyhledávání v okamžiku, kdy požadavek
  skončí“. Alternativa (`ES_REFRESH=false`) by zápisy zrychlila, ale odebrané
  oprávnění by zůstalo vyhledatelné až po dobu intervalu obnovení. To je
  kompromis z ADR-4 v jediném nastavení.
- **Úložiště** 3.23 GB, jen 5× více než při 1 M pro 10× více dat (viz sekce
  2.1). Metadata jsou uložená, ale neindexovaná (`dynamic: false`). Filtrování
  podle metadat by vyžadovalo změny mapování a více úložiště.
- **Import** rostl rychleji než data (17 s → 228 s).
- **OpenSearch** používá stejný adaptér a na notebooku byl při 1 M
  s Elasticsearch přibližně vyrovnaný. Má soubor s hooky, ale na sdíleném stroji
  nemá výsledek.

### 3.4 Cassandra

- **Nejrychlejší zápisy a ingest** (386 dokumentů/s, změny oprávnění
  2.4–2.8 ms) a ingest se s větším počtem CPU zlepšil.
- **Vyhledávání je 40–115× pomalejší než v PostgreSQL** (50–176 ms) a souběžnost
  zůstává na 40–50 vyhledávání/s bez ohledu na počet klientů a CPU. Cassandra
  neumí řadit ani spojovat napříč partitions, takže adaptér načte partitions
  uživatele a pak je sloučí a seřadí v Node.js. Tato práce probíhá při každém
  vyhledávání v API, ne v databázi, takže více CPU pro databázi nepomůže.
  Náročný uživatel se s objemem dat zpomalil o 28 % (137 → 176 ms), protože
  slučování zpracovává více řádků. Adaptér navíc čte **celé partitions**:
  sloupec `did` je typu `text`, takže dotaz nemá rozsah `did > ?` ani `LIMIT`
  a každé vyhledávání přečte všechna oprávnění každé skupiny uživatele
  v daném bucketu (až 289 k řádků pro největší skupinu při 1 M; viz
  [`schema.cs.md`](schema.cs.md), sekce 5). Číselné `did` s rozsahem a limitem
  by každé partition umožnilo skončit po jedné stránce; to se nezkoušelo.
- **Odebrání oprávnění** se ve vyhledávání projeví asi po 53 ms, beze změny.
- **Nejpomalejší import:** 23 minut pro 10 M na sdíleném stroji (dřívější běh
  s 10 M na notebooku trval 66–84 min). Roste lineárně, takže 1.4 B by s jedním
  loaderem trvalo přibližně dva dny.
- **Hodí se** pro tento dotaz jen spolu se samostatným vyhledávacím indexem;
  to odpovídá závěru vlastníka.

## 4. Průřezové závěry

1. **Způsob, jakým adaptér sestavuje stránku, je přinejmenším stejně důležitý jako databáze, na které běží.** Všechny čtyři adaptéry ukládají `principál → dokumenty`, ale stránku sestavují různě. Dva nejrychlejší nechají databázi výsledky sloučit a skončit po jedné stránce: PostgreSQL pomocí `LATERAL ... LIMIT`, Elasticsearch pomocí řazení indexu a předčasného ukončení. Dva pomalejší slučují v aplikaci (Cassandra) nebo při každém čtení odstraňují duplicitní verze řádků (ClickHouse `FINAL`). Běh s 10 M tomu odpovídá: časy jednotlivých vyhledávání zůstaly při desetkrát větším objemu dat zhruba stejné.
2. **Doba odebrání oprávnění se mezi databázemi výrazně liší.** Pohybuje se od přibližně 5 ms (PostgreSQL) přes 10 ms (ClickHouse) a 53 ms (Cassandra) až po přibližně 1 s (Elasticsearch) a při 1 M i 10 M byla podobná. Hodnota pro Elasticsearch vychází z nastavení `refresh=wait_for`, díky kterému je změna viditelná hned po dokončení požadavku (sekce 3.3). Odebrání oprávnění je bezpečnostní vlastnost, takže klientova lhůta pro odebrání je při výběru důležitým faktorem.
3. **V souběžnosti se oba běhy liší nejvíce.** S dvojnásobkem CPU se propustnost při 100 klientech u PostgreSQL a ClickHouse zhruba zdvojnásobila a u Elasticsearch klesla o více než polovinu. Jednotlivé požadavky to neukázaly: první stránka v Elasticsearch byla při 10 M zhruba stejně rychlá jako při 1 M. Pod zátěží se tedy databáze s rostoucím objemem dat od sebe zřetelněji oddělují.
4. **Komprimující databáze potřebují méně místa**: ClickHouse 2.38 GB, Elasticsearch 3.23 GB, Cassandra 4.57 GB, PostgreSQL 12.42 GB při 10 M. Lineární projekce na 1.4 B dokumentů (×140) dává tyto řády:

   | | PostgreSQL | ClickHouse | Elasticsearch | Cassandra |
   | --- | ---: | ---: | ---: | ---: |
   | Úložiště (z 10 M) | ~1.7 TB | ~0.33 TB | ~0.45 TB | ~0.64 TB |
   | Úložiště (z 1 M) | ~1.7 TB | ~0.33 TB | ~0.88 TB | ~0.56 TB |
   | Import s jedním loaderem (z 10 M) | ~5 h | ~4 h | ~9 h | ~54 h |

   PostgreSQL a ClickHouse dávají z obou velikostí datasetu stejnou projekci. Úložiště Elasticsearch rostlo mezi oběma běhy pomaleji než data, proto se jeho dva odhady liší. Všechny hodnoty platí pro jeden uzel bez replik.
5. **Velikost skupiny měla na čas stránky malý vliv.** Největší běžná skupina (S6b) vzrostla z 289 k na 2.4 M dokumentů a ve všech databázích zůstala zhruba stejně rychlá jako celofiremní skupina (S6a), protože žádný adaptér nečte pro sestavení jedné stránky všechna oprávnění skupiny. Větší vliv měl počet skupin na uživatele (S2), s výjimkou Elasticsearch, kde je celý uživatel jeden dotaz. Větší vliv v Elasticsearch měla také hloubka stránky (S5).

## 5. Doporučení

**PostgreSQL s fan-outem při čtení** zůstává nejlepším kandidátem ve všem, co
bylo měřeno: latence vyhledávání s objemem dat nerostla, odebrání oprávnění
zůstává pod 5 ms a jeho náskok v souběžnosti se zvětšil (5 000 vs 650
vyhledávání/s oproti Elasticsearch při 100 klientech). Zároveň má nejjednodušší
provoz.
**Elasticsearch** je stále nejsilnější alternativou, pokud klient potřebuje
vyhledávání v metadatech nebo horizontální škálování a dokáže akceptovat
zpoždění obnovení u změn oprávnění, ale jeho výsledky souběžnosti a hluboké
stránky při 10 M jeho pozici oslabují: aby stačil, potřeboval by více shardů
nebo uzlů, což nebylo testováno.

Co by to ještě mohlo změnit:

- **Škála:** PostgreSQL je jeden uzel a při 10 M se jeho data stále téměř vejdou
  do paměti. Pokud by 100 M (přibližně 124 GB, nad rámec paměti kontejneru)
  ukázalo zhoršení, nebo by se 1.4 B (přibližně 1.7 TB) nevešlo na jeden server,
  stane se rozhodujícím sharding Elasticsearch.
- **Požadavky:** řazení nebo filtrování podle metadat rozbíjí stránku řazenou
  podle DID v PostgreSQL (ADR-5) a zvýhodňuje Elasticsearch.
- **Reálná data:** jiné rozložení u klienta (skupiny na uživatele, velikosti
  skupin) posouvá náklady na skupinu.

ClickHouse se hodí pro archivní a analytické použití, ne pro interaktivní
vyhledávání. Cassandra se hodí jen jako úložiště pro zápisy za samostatným
vyhledávacím indexem.

## 6. Ohrožení validity

- **Mezi běhy se změnily dvě proměnné.** Běh s 10 M měl desetkrát více dat
  a dvojnásobek CPU a paměti pro každou databázi. Zlepšení mohou pocházet
  z většího výkonu a skrývat zpomalení způsobené daty; jen výsledky, které
  zůstaly stejné nebo se zhoršily, lze s jistou mírou jistoty přičíst velikosti
  dat.
- **Jeden běh na databázi a velikost.** Zejména S10 se mezi běhy liší (u
  Elasticsearch bylo 10 klientů s ingestem při obou velikostech rychlejších než
  bez něj).
- **Převážně v paměti.** Při 10 M se data každé databáze vejdou, nebo téměř
  vejdou, do 16 GB jejího kontejneru a měření „po restartu“ restartuje jen
  databázový proces, ne cache stránek operačního systému. Chování omezené
  diskem se neměřilo.
- **Syntetická data:** počty oprávnění, velikosti skupin a rozložení jsou
  předpoklady generátoru, ne údaje od klienta.
- **Windows a Docker Desktop:** databáze běží ve VM se síťovou vrstvou Dockeru
  mezi API a databází. S10 tím může být omezen, případně 4 procesy API, spíše
  než databází; strop PostgreSQL na 5 000/s může být takovým limitem.
- **Kvalita adaptérů se liší:** každý vlastník ladil svůj vlastní adaptér.
  Výsledek odráží databázi *i* to, jak dobře ji adaptér využívá (viz nastavení
  obnovení a jediný shard u Elasticsearch a řazení na straně aplikace
  u Cassandry).
- **Jeden uzel pro každou databázi.** Cassandra i Elasticsearch jsou navrženy
  pro clustery a jejich silné stránky, distribuce a replikace, nebyly
  vyzkoušeny.
