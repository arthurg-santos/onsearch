# OnSearch

Motor de busca independente escrito em Node.js. O crawler, o índice invertido, o ranking e a interface são deste projeto: nenhuma consulta é enviada a Google, Bing, Brave, DuckDuckGo ou outro buscador.

O índice canônico fica em `index/sites.json` e `index/images.json`. Toda busca usa apenas esses arquivos carregados em memória. Índices auxiliares existem para acelerar a inicialização, mas podem ser apagados e reconstruídos a qualquer momento.

O repositório inclui uma coleta inicial pequena no índice canônico, feita com este mesmo crawler. Para ampliar ou atualizar, rode o crawler e reinicie o servidor.

## Requisitos

- Node.js 20.11 ou superior. O projeto foi testado com Node 26.
- Nenhuma dependência de runtime. `npm install` não instala pacotes externos.

## Início rápido

```bash
git clone git@github.com:arthurg-santos/onsearch.git
cd onsearch
npm install
npm start
```

Abra `http://127.0.0.1:3000`. Para ampliar o índice inicial, rode `npm run crawler` em outro terminal e reinicie o servidor; ele lê o índice apenas na inicialização.

Para testar o fluxo completo sem tocar no índice do projeto nem acessar a internet:

```bash
npm run crawl:local
```

Esse comando sobe um site sintético em `127.0.0.1`, libera acesso privado somente para esse teste, grava em um diretório temporário e mostra duas consultas de exemplo.

## Comandos

| Comando | O que faz |
| --- | --- |
| `npm start` | Serve a interface e a API com o índice atual. |
| `npm run crawler` | Roda o crawler com as sementes da configuração. |
| `npm run index:rebuild` | Reconstrói o índice auxiliar a partir dos JSON canônicos. |
| `npm run stats` | Mostra contagens do índice; aceita `--json`. |
| `npm run benchmark` | Mede construção de índice e latência de consultas. |
| `npm run crawl:local` | Executa um crawl de demonstração isolado em `127.0.0.1`. |
| `npm test` | Roda a suíte com o test runner do Node. |

O crawler aceita opções:

```bash
node src/cli/commands.js crawl \
  --seed https://example.org/ \
  --depth 2 \
  --max-pages 50 \
  --max-pages-per-domain 10 \
  --interval 1200 \
  --json
```

`--continuous` mantém ciclos contínuos. `--no-journal` desliga o journal de recuperação. `--no-aux` ignora o cache auxiliar. `--allow-domain` e `--block-domain` aceitam domínio ou curinga (`*.example.org`). Também existem `--seeds`, `--concurrency`, `--per-domain-concurrency`, `--timeout` e `--max-bytes`. `--quiet` reduz o log e `--verbose` mostra depuração.

## Como funciona

O crawler parte das sementes, normaliza URLs, consulta o `robots.txt` de cada origem e mantém uma fila por domínio. Ele limita profundidade, páginas por domínio, páginas totais, tamanho da fila, tamanho de resposta e tempo de requisição. Armadilhas comuns são recusadas antes da requisição: paginação absurda, caminhos repetidos, excesso de parâmetros, extensões não HTML e excesso de URLs com a mesma forma.

Cada resposta HTML passa por um scanner próprio, sem dependências, que extrai título, descrição, texto visível, idioma declarado, data de publicação, canonical, diretivas `robots`, links e imagens. `noindex` impede a indexação; `nofollow` impede seguir links; `X-Robots-Tag` também é respeitado. Imagens são guardadas apenas como URL e metadados. O crawler nunca baixa a imagem.

O índice de sites usa campos separados para título, descrição, corpo e palavras-chave. A consulta passa por normalização de caixa e acentos, remoção de stopwords e busca no índice invertido. O ranking combina BM25F por campo, cobertura dos termos, autoridade simples do domínio por quantidade e qualidade, frescor da publicação e bônus para frases entre aspas. Correspondência parcial é feita por expansão de prefixo: sempre no último termo da consulta e em qualquer termo sem entrada exata. Resultados são deduplicados por URL canônica e por hash de conteúdo.

O índice de imagens usa o texto alternativo, a URL da página, o domínio e a URL do arquivo. O ranking é BM25 sobre esses quatro campos, com cobertura e bônus de domínio. A resposta contém somente metadados; a interface carrega a imagem diretamente da origem, se o navegador conseguir.

## Armazenamento

`index/sites.json` é um array de documentos. A cópia versionada no repositório é uma amostra pequena, coletada de páginas públicas; apague os dois arquivos canônicos se quiser começar do zero.

```json
{
  "url": "https://exemplo.org/noticia",
  "originalUrl": "https://exemplo.org/noticia",
  "title": "Título da página",
  "description": "Descrição extraída ou derivada do conteúdo.",
  "content": "Texto visível da página.",
  "domain": "exemplo.org",
  "language": "pt",
  "indexedAt": "2026-12-09T12:00:00.000Z",
  "httpStatus": 200,
  "keywords": ["busca", "indice"],
  "contentHash": "sha1-do-conteudo",
  "quality": 0.82,
  "depth": 1,
  "publishedAt": null,
  "contentType": "text/html"
}
```

`index/images.json` é um array de metadados:

```json
{
  "imageUrl": "https://exemplo.org/foto.jpg",
  "pageUrl": "https://exemplo.org/noticia",
  "alt": "Descrição da imagem ou string vazia",
  "domain": "exemplo.org",
  "indexedAt": "2026-12-09T12:00:00.000Z"
}
```

As gravações usam arquivo temporário, `fsync` e `rename` atômico. Antes de sobrescrever, o JSON anterior é copiado para `data/backups/` com rotação. Se o arquivo principal estiver corrompido, o carregamento tenta backup, arquivo temporário válido e, por último, o journal.

O journal fica em `data/journal.ndjson`. Cada linha é uma operação `page` ou `remove`; ele é reproduzido na inicialização e truncado somente depois que os canônicos foram gravados. `data/aux-index.bin` guarda o índice invertido serializado com `v8`, identificado por fingerprint dos documentos e imagens. Se o fingerprint não bater, o cache é ignorado e o índice é reconstruído.

O arquivo `index/.write.lock` impede dois crawlers de escreverem ao mesmo tempo. O servidor abre o índice como leitor e não disputa o lock.

## API

Todas as rotas aceitam `GET` e `HEAD`. As respostas são JSON, exceto a interface estática.

### `GET /api/search?q=termo&page=1&limit=10`

Busca sites. `q` é obrigatório e tem limite de 200 caracteres. `limit` vai até 50; `page` é limitado pelo deslocamento máximo configurado (1.000 resultados).

```json
{
  "query": "astronomia",
  "page": 1,
  "limit": 10,
  "total": 2,
  "totalPages": 1,
  "hasMore": false,
  "terms": [{ "term": "astronomia", "docs": 2 }],
  "results": [
    {
      "title": "Notícia sobre astronomia",
      "description": "Uma notícia de demonstração.",
      "snippet": "A equipe do observatório apresentou um novo mapa de estrelas.",
      "url": "https://exemplo.org/noticia",
      "domain": "exemplo.org",
      "language": "pt",
      "indexedAt": "2026-12-09T12:00:00.000Z",
      "publishedAt": null,
      "httpStatus": 200,
      "score": 4.12
    }
  ],
  "tookMs": 0.42
}
```

### `GET /api/images?q=termo&page=1&limit=12`

Mesmos parâmetros e formato de paginação. Cada resultado tem `imageUrl`, `pageUrl`, `alt`, `domain`, `indexedAt` e `score`.

### `GET /api/stats`

Devolve versão, documentos, imagens, domínios, termos, última indexação, conteúdo médio, idiomas, tempo de atividade, memória RSS e contadores de API.

### `GET /api/health`

Devolve `status`, nome, versão, tempo de atividade e contagens básicas do índice. Serve para monitoramento; não substitui `/api/stats`.

O servidor aplica limite de 240 requisições de API por minuto por IP de origem, cabeçalhos de segurança, CSP restritiva e limite de URL. O host padrão é `127.0.0.1`.

## Configuração

O arquivo `config/local.json` é opcional e sobrescreve os padrões de `src/config/config.js`. Comece copiando o exemplo:

```bash
mkdir -p config
cp config/local.example.json config/local.json
```

O exemplo usa poucas sementes e limites menores. Os valores principais:

| Seção | Chave | Padrão | Efeito |
| --- | --- | --- | --- |
| `server` | `host`, `port` | `127.0.0.1`, `3000` | Endereço da interface e da API. |
| `server` | `apiRateLimit` | 240/min | Limite de requisições de API por cliente. |
| `search` | `defaultLimit`, `maxLimit` | 10, 50 | Resultados por página. |
| `search` | `maxOffset` | 1000 | Maior deslocamento permitido. |
| `search` | `k1`, `b` | 1.2, 0.75 | Parâmetros do BM25. |
| `search` | `fieldBoosts` | título 3.2 | Pesos de título, descrição, corpo e palavras-chave. |
| `search` | `prefix` | ativo, mínimo 3 | Expansão de prefixo e peso de 0.55. |
| `crawler` | `maxDepth` | 3 | Profundidade a partir da semente. |
| `crawler` | `maxTotalPages` | 400 | Teto absoluto por execução. |
| `crawler` | `maxPagesPerDomain` | 60 | Teto por domínio. |
| `crawler` | `concurrency` | 8 | Requisições simultâneas no total. |
| `crawler` | `perDomainConcurrency` | 1 | Requisições simultâneas por domínio. |
| `crawler` | `requestIntervalMs` | 1000 | Intervalo mínimo entre requisições ao mesmo domínio. |
| `crawler` | `timeoutMs` | 15000 | Tempo limite por requisição. |
| `crawler` | `maxResponseBytes` | 5 MiB | Tamanho máximo, já descomprimido. |
| `crawler` | `maxContentChars` | 200000 | Texto máximo guardado por página. |
| `crawler` | `maxRedirects` | 5 | Redirecionamentos seguidos por requisição. |
| `crawler` | `maxQueue` | 20000 | Tamanho máximo da fila. |
| `crawler` | `maxUrlsPerPage` | 150 | Links extraídos por página. |
| `crawler` | `maxImagesPerPage` | 200 | Imagens extraídas por página. |
| `crawler` | `retry` | 3 tentativas | Backoff exponencial e respeito a `Retry-After`. |
| `security` | `allowPrivateHosts` | `false` | Libera IPs privados; use apenas em teste. |
| `security` | `allowedPorts` | 80, 443 | Portas aceitas fora do modo de teste. |

Também é possível definir `ONSEARCH_HOST` e `ONSEARCH_PORT` por ambiente. O arquivo `config/local.json` não é versionado.

## Segurança e ética de rastreamento

O crawler usa `OnSearchBot/1.0 (+https://github.com/arthurg-santos/onsearch)` e segue o RFC 9309. Grupos de `robots.txt` são combinados, a regra mais longa vence e `Allow` ganha empate. `404` é tratado como ausência de regras; `429` e erros `5xx` bloqueiam a origem, com reaproveitamento de cache antigo dentro de uma janela limitada. `Crawl-delay` é aplicado no agendador.

O fetcher resolve o DNS antes de conectar e usa o IP resolvido no socket, o que evita rebinding entre validação e conexão. Endereços privados, loopback, link-local, multicast, reservados e faixas IPv6 equivalentes são bloqueados; redirecionamentos passam pela mesma validação, inclusive `robots.txt` do destino. Credenciais na URL, portas fora da lista e cabeçalhos acima do limite são recusados.

O projeto não tenta contornar CAPTCHA, login, paywall, bloqueio por `401`/`403` ou proteção equivalente. Não executa JavaScript de terceiros nem baixa imagens. Se um site pedir para não rastrear, a página não entra no índice.

`allowPrivateHosts` existe para testes locais e para o `crawl:local`. Mantenha `false` em produção. Se o servidor for exposto além de `127.0.0.1`, coloque autenticação e um proxy na frente; a API não tem contas de usuário.

## Limitações conhecidas

- O índice inteiro vive em memória. É adequado para dezenas de milhares de documentos, não para a web inteira.
- Não há renderização de JavaScript. Sites cujo conteúdo só aparece no navegador podem ser indexados com pouco texto.
- PDFs, planilhas, apresentações e outros formatos binários são ignorados. O foco é HTML.
- Não há stemming nem lematização. A normalização remove caixa e acentos; o prefixo cobre parte das variações, mas "correr" e "corrido" continuam termos distintos.
- Não há grafo de links nem texto âncora no ranking. Peso vem dos campos do documento, qualidade, domínio e data.
- Frases entre aspas recebem bônus, não funcionam como filtro estrito.
- O servidor não recarrega o índice em tempo real. Reinicie após uma coleta.
- Apenas um escritor pode operar por vez. Leitores concorrentes são permitidos.
- A interface carrega imagens diretamente da origem. Se a origem bloquear hotlink ou estiver fora do ar, o cartão mostra o fallback.
- A tipografia da interface usa Source Sans 3, servida pelo Google Fonts. A página faz essa requisição externa; a API e as consultas continuam locais.
- O limite de resultados por consulta é finito (1.000 de deslocamento por padrão), o que evita varreduras profundas na API pública.

## Testes

```bash
npm test
```

A suíte cobre normalização de URL e armadilhas, parser de `robots.txt` e cache, extração de HTML, codificação de caracteres, tokenização e consulta, ranking e paginação, deduplicação, busca de imagens, recuperação de JSON corrompido, backups, journal, lock de escrita, concorrência, SSRF, redirecionamentos, compressão, limites de resposta, integração do crawler com servidor local, endpoints da API, cabeçalhos de segurança, rate limit e interface estática.

O crawl local também serve como verificação de ponta a ponta:

```bash
npm run crawl:local
```

## Benchmark

```bash
npm run benchmark
```

O modo padrão gera um corpus sintético determinístico com 5.000 sites, 2.000 imagens e semente 42. São medidos: geração do corpus, construção dos dois índices, latência de 500 consultas de sites e 500 de imagens, percentis, vazão, média de resultados e memória RSS. Os números são medidos no processo atual; o script não inventa valores nem usa uma tabela fixa.

Para medir o índice canônico já coletado:

```bash
node scripts/benchmark.js --from-index --queries 200
```

Os parâmetros `--docs`, `--images`, `--queries`, `--seed` e `--json` permitem repetir a medição com outro tamanho ou formato de saída. A máquina usada muda o resultado; compare execuções na mesma máquina.

Uma medição local feita em 9 de dezembro de 2026, com Node 26.14.0 em Windows 10 x64, Intel Core i5-660 e 12 GB de RAM, sobre o corpus sintético padrão:

| Etapa | Resultado |
| --- | --- |
| Construção do índice de sites | 890 ms, 2.500 termos |
| Construção do índice de imagens | 78 ms |
| Consultas de sites | média 4,09 ms; p50 3,97 ms; p95 8,19 ms; p99 14,63 ms |
| Consultas de imagens | média 0,36 ms; p50 0,27 ms; p95 0,73 ms; p99 1,09 ms |
| Vazão de sites | 244 consultas/s |
| RSS após a medição | 194,0 MB |

Esses números descrevem apenas esse corpus e essa máquina. Não são uma previsão para conteúdo real.

## Estrutura

```text
src/
  api/          servidor HTTP, rotas e segurança
  cli/          comandos de crawl, rebuild e stats
  config/       padrões e carregamento de configuração
  crawler/      fetcher, robots, extrator, normalizador e orquestração
  images/       índice e ranking de imagens
  search/       tokenizador, índice invertido, BM25 e ranking
  storage/      JSON atômico, journal, backups e IndexManager
  util/         log
public/         interface estática, CSS e JS
scripts/        benchmark, crawl local e utilitários
tests/          testes com node:test
index/          canônicos sites.json e images.json
data/           journal, backups e cache auxiliar (gerado, ignorado pelo Git)
```

## Licença

MIT. Copyright (c) 2026 arthurg-santos. Consulte `LICENSE`.
