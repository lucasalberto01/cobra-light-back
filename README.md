# Cobra Light · Backend (`cobra-light-back`)

API, coletor automático e motor de histórico/diff do **Cobra Light**, o centro de monitoramento das ocorrências emergenciais de energia da Light no Rio de Janeiro.

Este repositório é **somente backend**. O dashboard fica no repositório separado `cobra-light-front`, que consome esta API por HTTP/SSE.

- **Stack:** Node.js 22.5+ (recomendado 24), TypeScript, Express 5, PostgreSQL (produção) / SQLite (fallback local), Redis (cache opcional), SSE.
- **Fontes:** APIs públicas do [Mapa de Ocorrências da Light](https://mapa-ocorrencias.light.com.br/) (REN 1137) + GeoJSON oficial de bairros.
- **Testes:** Vitest - 7 arquivos, 58 testes.
- **Acesso:** leitura pública; coletas manuais e alterações de configuração exigem `ADMIN_TOKEN` (veja [Configurações](#configurações)).

---

## Sumário

- [Rodando localmente](#rodando-localmente)
- [Endpoints](#endpoints)
- [Como os dados são capturados](#como-os-dados-são-capturados)
- [Como o diff é calculado](#como-o-diff-é-calculado)
- [Decisões e limitações dos dados](#decisões-e-limitações-dos-dados)
- [Configurações](#configurações)
- [Testes](#testes)
- [Deploy no CobraPloy](#deploy-no-cobraploy)
- [Estrutura](#estrutura)
- [Scripts](#scripts)

---

## Rodando localmente

Requisitos: Node.js ≥ 22.5 (recomendado 24, necessário para `node:sqlite`) e npm.

```bash
cd C:\PROJECT\cobra-light-back
npm install
npm run dev          # desenvolvimento: tsx watch server/index.ts
```

- API: <http://localhost:8787>
- Health check: <http://localhost:8787/api/health>
- Sem `DATABASE_URL`, o schema SQLite é criado em `data/cobra-light.db`. Com `DATABASE_URL`, as tabelas são criadas automaticamente no PostgreSQL (schema `public`, ou `PG_SCHEMA` se definido). A primeira coleta é disparada imediatamente.
- Com `REDIS_URL`, as leituras mais pesadas ficam em cache por `CACHE_TTL_SECONDS` (padrão 20s) e o cache é invalidado automaticamente a cada nova coleta. Sem Redis, a API funciona igual, sem cache.
- Em produção local:

```bash
npm run build        # esbuild → dist-server/index.js
npm start            # node dist-server/index.js
```

O frontend (`cobra-light-front`) precisa estar rodando separadamente. Em desenvolvimento, o Vite dele faz proxy de `/api` para `http://localhost:8787`; em produção, defina `CORS_ORIGINS` com a URL pública do frontend.

### Variáveis de ambiente

Copie `.env.example` para `.env` se necessário. O arquivo é lido por `server/env.ts` com o leitor nativo do Node.

| Variável | Padrão | Descrição |
|---|---|---|
| `PORT` | `8787` | Porta HTTP (o CobraPloy injeta `PORT` em produção) |
| `HOST` | `0.0.0.0` | Interface de bind |
| `COLLECT_INTERVAL_SECONDS` | `60` | Intervalo inicial da coleta automática (15–3600s); ajustável pela tela Sistema |
| `DISABLE_COLLECTOR` | `0` | `1` desliga o coletor embutido (use `npm run collect` em outro processo/cron) |
| `DATABASE_URL` | vazio | Connection string do PostgreSQL (ex.: `postgresql://usuario:senha@host:porta/banco`). Quando definida, o PostgreSQL substitui o SQLite. O addon do CobraPloy não usa SSL; defina `DATABASE_SSL=1` se o seu provedor exigir |
| `PG_SCHEMA` | `public` | Schema PostgreSQL alternativo (útil para testes isolados) |
| `REDIS_URL` | vazio | Connection string do Redis (ex.: `redis://...`). Habilita cache das leituras; opcional |
| `CACHE_TTL_SECONDS` | `20` | Validade das respostas em cache no Redis |
| `DATABASE_PATH` | `./data/cobra-light.db` | Caminho do arquivo SQLite (usado apenas quando `DATABASE_URL` não está definido) |
| `CORS_ORIGINS` | `*` | Origens do frontend permitidas, separadas por vírgula. Em produção use a URL exata do frontend |
| `LIGHT_BASE_URL` | `https://mapa-ocorrencias.light.com.br` | Base das fontes oficiais |
| `ADMIN_TOKEN` | vazio | Token das ações administrativas (`POST /api/collect` e `PUT /api/settings`). **Obrigatório em produção pública.** Sem ele, apenas requisições locais (loopback) podem administrar. Aceito em `Authorization: Bearer <token>` ou `X-Admin-Token` |

---

## Endpoints

Todas as rotas retornam JSON, exceto `/api/stream` (`text/event-stream`) e `/api/geo/neighborhoods.geojson` (`application/geo+json`). Erros seguem `{ "error": "mensagem" }`.

| Método | Rota | Descrição |
|---|---|---|
| GET | `/` | Identificação da API e links |
| GET | `/api/health` | Status, versão, último snapshot e estado do coletor |
| GET | `/api/overview` | Visão geral: snapshot atual/anterior, histórico de 24h, rankings, situações, duração, cobertura |
| GET | `/api/series?range=24h&start=&end=&from=&to=&maxPoints=` | Série temporal (`1h`, `6h`, `12h`, `24h`, `7d`, `30d`, `all`), janela personalizada por data/hora ISO (`start`/`end`, resposta com `range: "custom"`) ou intervalo por ids de snapshot (`from`/`to`) |
| GET | `/api/regions?level=municipality\|neighborhood&snapshot=&compareId=&compare=previous\|first\|none` | Ranking regional com comparação |
| GET | `/api/region-detail?level=&key=&snapshot=&compareId=&compare=` | Região: métricas, delta, histórico e ocorrências |
| GET | `/api/occurrences?snapshot=&q=&municipality=&neighborhood=&situation=&type=&team=any\|with\|without&minAffected=&sort=&order=&page=&pageSize=` | Ocorrências com facetas e resumo do filtro (`pageSize` até 5000 para exportação) |
| GET | `/api/occurrences/:numero?snapshot=` | Histórico individual da ocorrência entre coletas |
| GET | `/api/teams?municipality=&neighborhood=` | Resumo das equipes: ativas agora, ocorrências atuais/históricas, bairros, tempo médio e última atuação. Os filtros opcionais limitam a lista às equipes com atuação atual no município/bairro |
| GET | `/api/teams/activity?range=24h&municipality=&neighborhood=` | Série geral: equipes distintas com ocorrências ativas e vínculos equipe × ocorrência em cada coleta do período (`1h`, `6h`, `12h`, `24h`, `7d`, `30d`, `all`), respeitando o recorte regional |
| GET | `/api/teams/:team` | Detalhe da equipe: ocorrências ativas, histórico, entradas/saídas e bairros por onde passou com primeiro/último registro |
| GET | `/api/teams/:team/activity?range=24h` | Série da equipe: em quantas ocorrências distintas ela aparecia em cada coleta do período (zero quando não aparecia em nenhuma) |
| GET | `/api/events?limit=&before=&category=&severity=` | Linha do tempo paginada por cursor. Categorias: `all`, `new`, `closed`, `status`, `affected`, `teams`, `region`, `state` |
| GET | `/api/diff?from=&to=` | Diff completo entre duas coletas (padrão: penúltima → última) |
| GET | `/api/snapshots?limit=` | Lista de coletas (mais recentes primeiro) com `changeStatus` (`baseline`, `changed`, `unchanged`), `eventCount` e `changeStats` (quantas mudaram/ficaram iguais, tempo médio entre mudanças e última mudança) |
| GET | `/api/system` | Coletor, banco, fontes, cobertura, execuções (com `changeStatus`/`eventCount` por snapshot) e configurações |
| GET | `/api/settings` | Intervalo e limites de impacto atuais |
| PUT | `/api/settings` | Atualiza `intervalSeconds` e/ou `thresholds` |
| POST | `/api/collect` | Dispara coleta manual (cooldown de 8s; `409` se já houver coleta em andamento) |
| GET | `/api/geo/neighborhoods.geojson` | GeoJSON normalizado e simplificado dos bairros (consumido pelo frontend) |
| GET | `/api/geo/coverage` | Cobertura geográfica resumida |
| GET | `/api/stream` | SSE: eventos `hello`, `snapshot`, `collection_error` |

Exemplos:

```bash
curl http://localhost:8787/api/health
curl http://localhost:8787/api/overview
curl "http://localhost:8787/api/diff?from=1&to=2"
curl -X POST http://localhost:8787/api/collect
curl -X PUT http://localhost:8787/api/settings -H "Content-Type: application/json" \
  -d '{"intervalSeconds":60,"thresholds":{"attention":1,"high":25,"critical":100,"extreme":500}}'
```

O frontend separado pode ser configurado em `CORS_ORIGINS`. Requisições sem cabeçalho `Origin` (curl, health checks, server-to-server) são sempre aceitas. O SSE também recebe os cabeçalhos de CORS por passar pelo mesmo middleware.

---

## Como os dados são capturados

A cada coleta, o servidor consulta em paralelo as três APIs JSON (timeout de 30s, até 3 tentativas por fonte, sem gravar snapshot parcial se alguma falhar):

| Fonte | Endpoint | Uso |
|---|---|---|
| Totalizador do estado | `/chi/totalizador/estado/RJ` | KPIs do estado: clientes sem energia, % com energia, ocorrências, equipes, CHI, status |
| Ocorrências por município | `/chi/ocorrencias/municipio` | Totais por município **e** lista detalhada de ocorrências (fonte principal) |
| Ocorrências por bairro | `/chi/ocorrencias/bairro` | Totais por bairro e complemento de ocorrências ausentes na lista por município |
| Geometria dos bairros | `/bairros.geojson` | Polígonos oficiais, baixados uma vez por `npm run geo` e servidos localmente simplificados |

Cada snapshot guarda:

- totais do estado e o horário informado pela fonte (`atualizadoEm`, convertido de America/Sao_Paulo para UTC);
- uma linha por município e por bairro;
- uma linha por ocorrência (número, tipo, situação, clientes atingidos, início, duração, CHI, equipes e status);
- eventos de mudança calculados entre a coleta atual e a anterior;
- metadados da execução (duração, latência, tamanho e consistência por fonte) em `collection_runs`.

### Tratamento de dados importantes

- **Dedupe de ocorrências:** a lista por município tem prioridade; o número da ocorrência é a chave e a lista por bairro só complementa números ausentes.
- **Equipes por bairro:** a API de bairros não traz total de equipes; ele é derivado da soma das equipes das ocorrências do bairro na coleta (vínculos de equipe, não necessariamente equipes únicas).
- **Percentual de bairro:** na API, `percentualImpactados` do bairro usa o total de clientes do **município** como denominador. O backend recalcula `% impactado = clientes sem energia do bairro ÷ clientes informados para o bairro`. A base ainda é municipal e pode variar entre bairros.
- **Percentual com energia do estado:** exibido como informado pela fonte no totalizador; nos municípios é recalculado como `100 − afetados ÷ clientes do município`.
- **Horário da fonte:** a Light atualiza os dados periodicamente; o horário `Fonte atualizada` pode ficar atrás do horário da coleta.

---

## Como o diff é calculado

### Linha do tempo (`events`)

A cada nova coleta, `server/diff.ts` compara a fotografia atual com a imediatamente anterior e grava eventos:

| Tipo | Gatilho | Severidade |
|---|---|---|
| `state_change` | Qualquer indicador do estado mudou (clientes, ocorrências, equipes, CHI) | positiva se clientes caíram; negativa se subiram; neutra se só outro indicador mudou |
| `occurrence_new` | Número não existia na coleta anterior | `info` se < 10 clientes; `negative` se ≥ 10 |
| `occurrence_closed` | Número existia antes e não aparece mais na lista ativa | `positive` — **possivelmente encerrada** (a fonte não confirma normalização) |
| `occurrence_status` | Mudou a situação (preparação → deslocamento → execução) | `positive` no avanço, `neutral` no retrocesso |
| `occurrence_affected_up/down` | Mudou a quantidade de clientes da ocorrência | negativa / positiva |
| `occurrence_teams_up/down` | Mudou o número de equipes | positiva no reforço, neutra na redução |
| `occurrence_teams_reassigned` | Mesmo número de equipes, IDs diferentes, ocorrência com ≥ 10 clientes | neutra |
| `region_worse` / `region_better` | Top 6 pioras e top 6 melhoras por variação de clientes sem energia, em cada nível (municípios e bairros) | negativa / positiva |

A primeira coleta é a linha de base e **não gera eventos**. Eventos são imutáveis e ficam disponíveis para a linha do tempo; a API oferece paginação por cursor (`before`), filtro por categoria e severidade.

### Equipes (`/api/teams` e `/api/teams/:team`)

As equipes são extraídas de `occurrences.teams_json` (códigos como `V42161`). O resumo (`/api/teams`) percorre o histórico uma vez e depois é atualizado de forma incremental em memória a cada nova coleta; `avgDurationHours` é a média da duração informada na última coleta em que a equipe estava em cada ocorrência. O detalhe (`/api/teams/:team`) compara as coletas em ordem para detectar **entradas** (primeira aparição ou retorno após ausência) e **saídas** (equipe some da ocorrência na coleta seguinte — inclusive quando volta depois — ou a ocorrência sai da lista ativa, usando a coleta seguinte como horário), além de agregar os bairros visitados com `firstSeenAt`/`lastSeenAt` e o histórico de cada ocorrência atendida. Códigos inválidos retornam `400`; equipe inexistente retorna `404`.

As séries de carga (`/api/teams/activity` e `/api/teams/:team/activity`) percorrem as coletas do período escolhido e devolvem um ponto por coleta: a geral conta **equipes distintas** com pelo menos uma ocorrência ativa (e os vínculos equipe × ocorrência) e a da equipe conta em quantas **ocorrências distintas** ela aparecia; quando não havia vínculo, o ponto vale zero. A série geral aceita `municipality`/`neighborhood` e devolve `snapshotsInRange`, `totalSnapshots`, `historyStartsAt`, `firstAt` e `lastAt` para a interface mostrar a janela realmente coberta.

### Coletas repetidas sem mudança na fonte

O coletor continua registrando uma coleta por ciclo mesmo quando a Light não publica uma mudança de estado (às vezes só o horário de atualização dos bairros muda). Para não mostrar `vs. coleta anterior = 0` indefinidamente, a comparação padrão de `/api/overview` (`baselineForDelta`), `/api/regions`, `/api/region-detail` e `/api/teams` ignora coletas com os mesmos indicadores principais (clientes sem energia, %, ocorrências, equipes, CHI e duração) e usa a última coleta anterior em que houve mudança; o campo `previous` continua sendo o snapshot imediatamente anterior. O `/api/diff` continua comparando exatamente as duas coletas escolhidas (e mostra diff vazio se forem idênticas).

### Flags de mudança e tempo médio para mudar (`/api/snapshots`)

Cada coleta recebe um `changeStatus`: `baseline` na primeira, `changed` quando gerou eventos ou mudou algum indicador principal em relação à coleta anterior, e `unchanged` quando repetiu os dados. `eventCount` traz quantos eventos foram gerados naquela coleta, e `changeStats.avgChangeIntervalSeconds` é a média dos intervalos entre a linha de base e as coletas que mudaram (ou entre mudanças consecutivas). Essas flags são calculadas pela API a partir dos eventos e dos snapshots, sem alterar o schema do banco.

### Comparador (`/api/diff`)

Compara diretamente duas coletas quaisquer:

- **Estado:** clientes sem energia, % com energia (pontos percentuais), ocorrências, equipes e CHI, com delta absoluto, percentual e tom;
- **Regiões:** antes, depois, delta e direção (`improved`, `worsened`, `stable`, `new`, `gone`);
- **Ocorrências:** novas, encerradas (presentes na base e ausentes no alvo) e alteradas (situação, clientes, equipes, tipo ou status). Duração e CHI não marcam uma ocorrência como “alterada” porque variam continuamente.

> O comparador olha apenas as duas pontas. Se uma ocorrência nasceu e saiu da lista entre as coletas, ela não aparece nele; a linha do tempo registra cada passagem entre coletas consecutivas.

---

## Decisões e limitações dos dados

- **O histórico começa na primeira coleta.** As APIs públicas da Light retornam o estado atual, sem série histórica. Não há dados sintéticos.
- **Divergências da fonte:** totalizador do estado, lista por município e lista por bairro nem sempre somam igual. O backend preserva os totais oficiais do estado nos KPIs, as listas normalizadas nas visões regionais e registra métricas de consistência em cada execução.
- **Cobertura geográfica:** o GeoJSON oficial tem 1.116 polígonos. Nomes com sufixo de UF (`CENTRO(RJ)`), abreviações (`ENG`, `PQ`, `STA`…) e grafias divergentes (`BRAZ DE PINA` → `BRAS DE PINA`, `MANTIQUEIRA` → `MANTIQUIRA`) são normalizados. Bairros sem correspondência confiável não são pintados no mapa e continuam nos totais e nas listas; ficam listados em `GET /api/system` → `coverage.unmatched`.
- **Duas chaves de bairro:** a identidade da região (`RIO DE JANEIRO|FREGUESIA IG`) é separada da chave do polígono (`RIO DE JANEIRO|FREGUESIA`). Duas regiões distintas da API não são fundidas nos rankings, mesmo apontando para o mesmo polígono; o frontend soma os valores no mapa.
- **Geometria simplificada:** o GeoJSON é simplificado (≈15 MB → ≈1,2 MB) por `scripts/build-geo.ts`. Os contornos servem para visualização, não para medição precisa de área.
- **Coleta e uso responsável:** intervalo padrão de 60s e mínimo de 15s. Evite intervalos agressivos: a fonte é um serviço público.
- **Privacidade:** nenhum dado pessoal. As ocorrências contêm número de protocolo, bairro, município, situação, duração, clientes afetados e IDs de equipe.
- **Crescimento do banco:** cada coleta armazena as ocorrências detalhadas; a 60s o SQLite cresce cerca de 40 MB por hora. Para uso contínuo por dias, aumente o intervalo na tela Sistema (ou implemente retenção/deduplicação).

---

## Configurações

Na tela **Sistema → Configurações** do frontend (ou via `PUT /api/settings`):

- **Intervalo de coleta:** inteiro entre 15 e 3600 segundos; o agendador é reprogramado imediatamente e o valor é persistido na tabela `settings`.
- **Limites de impacto** (clientes sem energia): atenção, elevado, crítico e extremo; inteiros não negativos e crescentes. Alteram o selo de impacto, o tooltip e a legenda do mapa após a revalidação das consultas.

Padrões: `atenção ≥ 1`, `elevado ≥ 25`, `crítico ≥ 100`, `extremo ≥ 500`; `0` clientes = Normal.

---

## Testes

```bash
npm test             # Vitest: 7 arquivos, 58 testes
npm run test:watch
npm run typecheck
npm run verify       # typecheck + testes + build de produção
```

| Arquivo | Tipo | O que cobre |
|---|---|---|
| `tests/normalize.test.ts` | Unidade | Acentuação, abreviações, remoção de sufixos como `CENTRO(RJ)`, aliases seguros, separação entre identidade da região e chave do polígono, tradução de enums e `prettyName` |
| `tests/impact.test.ts` | Unidade | Limites padrão e personalizados, entradas inválidas, validação de limites crescentes e metadados dos níveis |
| `tests/transform.test.ts` | Unidade | Normalização de um bundle da Light: datas de Brasília → UTC, dedupe de ocorrências por número, fallback pela lista de bairros, agregação de grafias colidentes, aliases, bairros sem polígono, equipes derivadas e métricas de consistência |
| `tests/diff.test.ts` | Unidade | Motor de eventos: estado, novas, saída da lista ativa, avanço/retrocesso de situação, clientes, equipes (reforço, redução e realocação), pioras/melhoras por município e bairro, limite de 6 por lado e ausência de eventos no baseline |
| `tests/analytics.test.ts` | Integração | SQLite temporário semeado com 3 coletas: séries e downsample, overview, regiões e detalhe, diff entre coletas, filtros/paginação/ordenação de ocorrências, histórico individual, paginação por cursor de eventos, contagens do sistema e opções de snapshot |
| `tests/auth.test.ts` | Unidade | Comparação de tokens em tempo constante, extração de `Authorization`/`X-Admin-Token`, bloqueio remoto sem `ADMIN_TOKEN` (somente loopback) e exigência do token correto quando configurado |

O teste de integração define `DATABASE_PATH` para um diretório temporário **antes** de importar o módulo de banco; o banco de desenvolvimento nunca é tocado. Com `DATABASE_URL` + `PG_SCHEMA` definidos, a mesma suíte roda contra um schema PostgreSQL isolado (o schema precisa estar limpo). Cada arquivo roda em um worker isolado do Vitest. Não há Selenium, Playwright, Puppeteer ou automação de navegador.

---

## Deploy no CobraPloy

O backend é um serviço **Git web** (buildpack Node/Paketo). O frontend é um `static_site` separado.

1. Suba este repositório no GitHub como `cobra-light-back` (branch `main`).
2. No projeto **light** do CobraPloy, crie um serviço **Web / Git** apontando para o repositório.
3. Configuração do serviço:
   - **Build:** `npm run build` (o buildpack Node executa o script `build`; o `esbuild` gera `dist-server/index.js`).
   - **Start script:** `start` → `node dist-server/index.js`.
   - **Health check:** `/api/health`.
   - **Porta:** injetada por `PORT` (o servidor faz bind em `0.0.0.0`).
4. Variáveis de ambiente recomendadas:

```env
CORS_ORIGINS=https://URL-DO-SEU-FRONTEND
COLLECT_INTERVAL_SECONDS=60
DISABLE_COLLECTOR=0
# Gere um valor aleatório: node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
ADMIN_TOKEN=COLE-UM-TOKEN-LONGO-E-ALEATORIO
# Credenciais dos addons do CobraPloy (cole os valores reais; nunca versione)
DATABASE_URL=postgresql://USUARIO:SENHA@HOST:PORTA/BANCO
REDIS_URL=redis://USUARIO:SENHA@HOST:PORTA/0
```

O dashboard é público e somente leitura. Sem `ADMIN_TOKEN`, apenas requisições loopback (desenvolvimento local) conseguem chamar `POST /api/collect` e `PUT /api/settings` — em produção esses endpoints ficam bloqueados com `401`. No frontend, o token é informado na tela **Fontes e coleta** e fica apenas no `sessionStorage` da aba.

5. No frontend, defina `VITE_API_URL=https://URL-DESTE-BACKEND` antes do build.

### Persistência no CobraPloy

Com `DATABASE_URL` definida, o histórico fica no **PostgreSQL** (addon do projeto) e sobrevive a deploys e reinícios do container. As tabelas são criadas automaticamente na primeira inicialização (`snapshots`, `municipalities`, `neighborhoods`, `occurrences`, `events`, `collection_runs`, `settings`, `geo_meta`). O `REDIS_URL` habilita o cache das leituras, invalidado a cada nova coleta.

- Sem `DATABASE_URL`, o backend usa SQLite local (`data/cobra-light.db`). Em serviço Git do CobraPloy o filesystem é efêmero, então esse modo serve apenas para demonstração.
- O volume de dados em PostgreSQL é grande a ~40 MB/hora com coletas de 60s (principalmente ocorrências por snapshot); para uso prolongado, aumente o intervalo na tela Sistema ou configure retenção no banco.
- Os testes Vitest usam SQLite temporário por padrão. Para rodar contra PostgreSQL: defina `DATABASE_URL` e `PG_SCHEMA` (ex.: `cobra_light_test`) antes de `npm test`; o schema precisa estar limpo.

---

## Estrutura

```text
cobra-light-back/
├── server/
│   ├── env.ts            # carrega .env da raiz antes dos demais módulos
│   ├── index.ts          # rotas Express, CORS, SSE, erros e bind HTTP
│   ├── scheduler.ts      # agendador da coleta automática, cooldown e estado do coletor
│   ├── collector.ts      # orquestra busca, normalização, diff, gravação e CLI
│   ├── light.ts          # clientes das APIs da Light, retry, timeout e parsing de datas
│   ├── transform.ts      # normalização do bundle da Light em snapshot
│   ├── diff.ts           # motor de eventos entre coletas
│   ├── analytics.ts      # overview, séries, regiões, ocorrências, diff, eventos, sistema
│   ├── repo.ts           # mapeamento SQL → objetos de domínio
│   ├── db.ts             # PostgreSQL (DATABASE_URL) ou SQLite (fallback), schema e settings
│   ├── cache.ts          # cache opcional em Redis (REDIS_URL)
│   ├── auth.ts           # token administrativo das rotas de escrita
│   ├── geo-index.ts      # índice de chaves de polígonos do GeoJSON normalizado
│   ├── bus.ts            # barramento interno para SSE
│   └── errors.ts
├── shared/               # cópia do backend de normalize/impact/types (o frontend tem a sua)
├── scripts/build-geo.ts  # download + simplificação + chaves normalizadas do GeoJSON
├── public/data/neighborhoods.geojson
├── tests/                # Vitest (unidade + integração)
├── data/                 # banco SQLite local (gitignored)
├── dist-server/          # bundle de produção gerado por `npm run build` (gitignored)
├── .env.example
└── package.json
```

O frontend mantém uma cópia de `shared/impact.ts`, `shared/normalize.ts` e `shared/types.ts` em `src/shared/`. Ao alterar um contrato, atualize os dois repositórios.

---

## Scripts

| Comando | O que faz |
|---|---|
| `npm run dev` | API + coletor em modo watch (`tsx watch`) |
| `npm run build` | Gera `dist-server/index.js` com esbuild |
| `npm start` | Executa o bundle de produção |
| `npm run collect` | Executa uma coleta única via CLI e encerra |
| `npm run geo` | Baixa, simplifica e normaliza o GeoJSON de bairros |
| `npm test` | Roda a suíte Vitest |
| `npm run test:watch` | Vitest em modo watch |
| `npm run typecheck` | Checagem de tipos com TypeScript |
| `npm run verify` | `typecheck` + `test` + `build` |

**Atribuições:** dados de ocorrências © Light Serviços de Eletricidade S.A. (públicos, REN 1137) · geometria dos bairros fornecida pela Light · OpenStreetMap / OpenFreeMap no frontend.
