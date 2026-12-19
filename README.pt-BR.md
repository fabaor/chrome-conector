🇺🇸 [English version](README.md)

# Chrome Conector

Ponte local em Node.js + extensão Chrome (Manifest V3) para um agente — por exemplo o Grok Bot — agir no seu Chrome, **somente quando você ligar a extensão**.

Criado por **Fabio Rieger**.

A extensão começa **desligada**. Enquanto estiver desligada, nenhum comando é executado.

## Aviso de segurança

Leia isto antes de instalar.

- Esta extensão pede a permissão **debugger** e acesso a todos os sites. Isso é necessário para digitar, clicar com o mouse de verdade, rolar, arrastar, usar atalhos e tirar print da página inteira. Com ela ligada, quem envia comandos pode ler e controlar as abas do seu Chrome.
- **Quem tem o token controla o Chrome**, enquanto a extensão estiver ligada. Trate o token como uma senha.
- **Nunca compartilhe o token**, não o coloque em repositório, print, e-mail ou chat público. Cada instalação gera o próprio token; o de outra pessoa não serve para você, e o seu não deve ir para lugar nenhum.
- A ponte escuta **apenas** em `127.0.0.1` (o próprio computador). Ela não fica aberta na internet. Mesmo assim, qualquer programa na sua máquina que conheça o token pode enviar comandos.
- O conector começa **desligado**. Ligue só quando quiser que o agente use o Chrome; desligue depois. Para mudanças em contas (enviar, apagar, alterar configuração), o combinado razoável é o agente pedir o seu OK antes.
- O uso é **por sua conta e risco**. Este software é oferecido como está, sem garantia — veja a [licença MIT](LICENSE).

## O que você precisa

- Google Chrome
- [Node.js](https://nodejs.org/) 18 ou mais recente (`node -v` no Terminal)

## Como instalar

### 1. Baixar o projeto

Clone este repositório ou baixe o ZIP e descompacte em uma pasta permanente (a extensão e a ponte vão apontar para ela).

Se a pasta `extensao/icons/` ainda não tiver os quatro arquivos PNG, gere os ícones oficiais:

```bash
node scripts/extract-icons.js
```

### 2. Subir a ponte local

No Terminal, na pasta deste projeto:

```bash
node bridge.js
```

Ela escuta **apenas** em `http://127.0.0.1:8765`.

Na primeira execução, um token aleatório é gravado em `~/.chrome-conector/token` (permissão `600`). O token também aparece no Terminal. Deixe essa janela aberta, ou use o LaunchAgent abaixo.

### 3. (Opcional, macOS) iniciar a ponte no login

Para a ponte subir sozinha quando você entrar no Mac:

1. No Terminal, anote o caminho do Node e o da pasta do projeto:

   ```bash
   which node
   pwd
   ```

2. Copie o modelo `macos/chrome-conector.plist.example` para `~/Library/LaunchAgents/com.fabiorieger.chrome-conector.plist`.
3. Troque `CAMINHO_DO_NODE` e `CAMINHO_DO_PROJETO` pelos caminhos reais (sem `~`; use o caminho completo, por exemplo `/Users/seu-usuario/...`).
4. Carregue o serviço:

   ```bash
   launchctl load ~/Library/LaunchAgents/com.fabiorieger.chrome-conector.plist
   ```

Para desativar: `launchctl unload ~/Library/LaunchAgents/com.fabiorieger.chrome-conector.plist`.

### 4. Instalar a extensão no Chrome

1. Abra `chrome://extensions`
2. Ative **Modo do desenvolvedor** (canto superior direito)
3. Clique em **Carregar sem compactação**
4. Escolha a pasta `extensao` deste projeto (a que contém o `manifest.json`)

### 5. Colar o token e ligar

1. Clique no ícone do Chrome Conector na barra do Chrome
2. Cole o token e clique em **Salvar token**
3. Clique em **Ligar**

Enquanto estiver ligada, o ícone mostra o selo **ON**.

## Para desligar

Clique no ícone da extensão e em **Desligar**. O selo ON some e o agente para de agir no Chrome.

Para encerrar a ponte (se você a subiu no Terminal), volte ao Terminal e aperte `Ctrl+C`. Se quiser, remova a extensão em `chrome://extensions`.

## Uso pela linha de comando

Os comandos vão para a ponte no próprio computador (nunca pela internet). Exemplo:

```bash
curl -sS -X POST http://127.0.0.1:8765/cmd \
  -H "X-Token: $(cat ~/.chrome-conector/token)" \
  -H "Content-Type: application/json" \
  -d '{"action":"list_tabs"}'
```

A ponte espera até 60 segundos pela resposta da extensão. Se a extensão estiver desligada, o comando não é executado.

## Ações

Todas recebem o `tabId` da aba, exceto `list_tabs` e `open_url`. Exemplos de JSON no corpo do `POST /cmd`:

**Abas e navegação**

```json
{"action":"list_tabs"}
{"action":"open_url","url":"https://example.com"}
{"action":"switch_tab","tabId":123}
{"action":"activate_tab","tabId":123}
{"action":"close_tab","tabId":123}
{"action":"navigate","tabId":123,"url":"https://example.com"}
{"action":"back","tabId":123}
{"action":"forward","tabId":123}
{"action":"reload","tabId":123}
```

`switch_tab` e `activate_tab` fazem a mesma coisa: ativam a aba e focam a janela. `open_url` sempre abre uma aba nova.

**Leitura e preenchimento**

```json
{"action":"read_page","tabId":123}
{"action":"get_html","tabId":123,"selector":"#titulo"}
{"action":"click","tabId":123,"selector":"#enviar"}
{"action":"fill","tabId":123,"selector":"#nome","value":"Fabio"}
{"action":"select_option","tabId":123,"selector":"#cor","value":"azul"}
{"action":"type","tabId":123,"selector":"#editor","text":"linha1\nlinha2","clear":true}
{"action":"wait","ms":500}
```

`click` usa o clique do DOM (às vezes insuficiente em menus do Google Docs). `type` digita no teclado de verdade. Desde a 0.5.0, `fill` e `type` leem o campo depois e devolvem `verified`: se o texto não ficou lá, o comando falha com `ok:false`. No texto, `\\n` vira Enter. `get_html` devolve o `outerHTML` (até cerca de 100 mil caracteres; `selector` é opcional).

**Mouse e teclado de verdade** (o Chrome mostra a faixa de depuração)

```json
{"action":"mouse_click","tabId":123,"selector":"#menu-btn"}
{"action":"mouse_click","tabId":123,"x":120,"y":80,"button":"right"}
{"action":"mouse_click","tabId":123,"selector":"#item","clickCount":2}
{"action":"mouse_move","tabId":123,"selector":"#hover"}
{"action":"scroll","tabId":123,"selector":"#fim"}
{"action":"scroll","tabId":123,"deltaY":800}
{"action":"drag","tabId":123,"fromX":40,"fromY":40,"toX":300,"toY":80}
{"action":"press_key","tabId":123,"key":"Enter"}
{"action":"press_key","tabId":123,"key":"Cmd+A"}
{"action":"press_key","tabId":123,"key":"Alt+/"}
{"action":"press_key","tabId":123,"key":"c","modifiers":{"cmd":true}}
```

`mouse_click` aceita `selector` (centro do elemento, com iframes simples da mesma origem) ou `x`,`y` da tela. Opções: `button` (`left`, `right`, `middle`), `clickCount` (2 = duplo clique) e `modifiers`. Atalhos como Cmd+A / Cmd+C / Cmd+V usam os comandos de edição do Chrome quando necessário.

**Print e JavaScript**

```json
{"action":"screenshot","tabId":123}
{"action":"screenshot","tabId":123,"full":true}
{"action":"eval","tabId":123,"expression":"document.title"}
```

`screenshot` com `full:true` captura a página inteira. A ação `eval` executa JavaScript na página e devolve o resultado; é poderosa — use só quando as outras ações não bastarem.

Não há ação para ler cookies.

**Cliques numerados**

Quando um botão ou link não tem seletor fácil, peça um print com os elementos clicáveis numerados, veja o número e clique por ele.

```json
{"action":"numbered_screenshot","tabId":123}
{"action":"click_number","tabId":123,"number":7}
{"action":"click_number","tabId":123,"number":7,"doubleClick":true}
{"action":"click_number","tabId":123,"number":4,"focus":true}
```

`numbered_screenshot` acha os elementos clicáveis visíveis na parte da página que está na tela (botões, links, campos, selects, `[role]` interativo, `contenteditable`, elementos com `onclick` ou `cursor: pointer`), inclusive em iframes da mesma origem e shadow DOM aberto. Deixa de fora o que está oculto, desabilitado, fora da tela, coberto por outro elemento ou repetido. Desenha crachás amarelos numerados (`1`, `2`, `3`…) em ordem de leitura, tira o print da aba em PNG e remove os crachás logo em seguida, mesmo se der erro. Devolve `dataUrl` (o print numerado) e `elements`, uma lista com `number`, `tag`, `role`, `text`, `cx`, `cy` (centro, em pixels CSS da aba) e `rect`. O mapa fica guardado por aba. Máximo de 150 números.

`click_number` clica no centro do item `number` do último print numerado daquela aba, com o mouse de verdade. `doubleClick:true` dá clique duplo; `focus:true` só coloca o foco no elemento, sem clicar. Dá erro claro se ainda não houve `numbered_screenshot` na aba, se o número não existe ou se a página mudou ou rolou desde o print (nesse caso, tire outro print numerado). Mudar só o `#` do endereço não invalida o mapa.
**Lote de ações (`batch`) e espera por elemento (`wait_for`)**

`batch` executa vários passos em **um único pedido**, na ordem. Cada passo é um comando normal. Um passo sem `tabId` usa a aba do passo anterior; depois de `open_url`, os passos seguintes usam a aba nova. `open_url`, `navigate` e `reload` esperam a página carregar antes do próximo passo.

```json
{
  "action": "batch",
  "stopOnError": true,
  "steps": [
    {"action": "open_url", "url": "https://example.com"},
    {"action": "wait_for", "selector": "h1", "timeoutMs": 5000},
    {"action": "read_page"}
  ]
}
```

A resposta traz `data.results`, um item por passo executado, com `step` (posição), `action`, `ok`, `ms` (duração) e `data` ou `error`. Com `stopOnError: true` (padrão), o lote para no primeiro passo que falhar e os passos seguintes não aparecem em `results` (`data.stopped: true`). Com `stopOnError: false`, segue até o fim. Se algum passo falhar, a resposta vem com `ok: false`. Limites: até 50 passos e cerca de 280 segundos por lote (a ponte espera até 300 segundos por um `batch`; pelos outros comandos, até 60).

`wait_for` espera um elemento aparecer na página, em vez de uma pausa fixa. `timeoutMs` é opcional (padrão 10 000, máximo 60 000). Se o elemento não aparecer a tempo, o passo falha. Também funciona fora de um lote.

```json
{"action":"wait_for","tabId":123,"selector":".resultado","timeoutMs":8000}
```

**Receitas: ensinar fazendo (gravar e repetir)**

Você faz uma tarefa uma vez no Chrome e o conector grava os passos como uma receita com nome. Depois é só mandar repetir.

```json
{"action":"record_start","name":"meu-fluxo"}
{"action":"record_status"}
{"action":"record_stop"}
{"action":"recipe_list"}
{"action":"recipe_run","name":"meu-fluxo","vars":{"senha":"..."}}
{"action":"recipe_delete","name":"meu-fluxo"}
```

1. `record_start` começa a gravar na aba ativa (ou na `tabId` informada). O nome aceita só letras minúsculas, números, `-` e `_`. Aparece uma pílula `● Gravando: meu-fluxo [Parar]` no canto superior direito da página.
2. Faça a tarefa normalmente: cliques, campos, selects, Enter e links que mudam de página. A gravação continua na página nova da mesma aba.
3. Para terminar, clique em **Parar** na pílula ou mande `record_stop`. A receita fica em `~/.chrome-conector/receitas/<nome>.json`.

Os passos gravados são `click`, `fill` (um por campo, com o valor final), `select`, `press` (Enter) e `navigate`. Cada um guarda `id`, `name`, `aria-label`, `placeholder`, seletor, texto e posição, para reencontrar o elemento depois. **Campo de senha nunca é gravado com o valor real:** fica `{{senha}}` com `isPassword: true`.

`recipe_run` repete a receita na aba ativa (ou na `tabId`). Opções: `navigate: true` abre antes o endereço onde a gravação começou; `stepDelayMs` é a pausa entre passos (padrão 300); `vars` troca os marcadores `{{chave}}`. Se faltar uma variável, como `{{senha}}`, nada é executado e volta um erro dizendo qual falta. A resposta traz um relatório passo a passo (`report`, com `by` dizendo como o elemento foi achado) e para no primeiro passo que falhar. `recipe_list` lista as receitas salvas e `recipe_delete` apaga uma.

## Novidades da versão 0.5.0

**Conferência depois de `fill` e `type`**

Depois de preencher ou digitar, o conector lê o campo e devolve `verified`.

- `verified:true`: o texto está no campo.
- Se o texto não entrou (campo somente leitura, máscara que apaga letras, limite de caracteres), o comando volta com `ok:false`, `verified:false` e `actual` com o que ficou no campo.
- `fill` recusa campo desabilitado ou somente leitura e campo de arquivo (para arquivo, use `upload`).
- `type` com Tab no texto não confere (o foco muda de campo) e devolve `verified:null`.
- **Campo de senha:** a conferência é feita dentro da página e só devolve `verified` e `secret:true`. O valor nunca é devolvido.

**Diálogos da página (alert, confirm, prompt)**

Um diálogo trava a aba. Durante `click`, `fill`, `select_option`, `upload`, `type`, `mouse_click` e `press_key`, o conector observa a aba. Se a página abrir um diálogo, o comando volta com `ok:false` e `data.dialog` com tipo, mensagem e endereço. O conector **não responde ao diálogo sozinho**.

```json
{"action":"dialog","tabId":123}
{"action":"dialog","tabId":123,"accept":false}
{"action":"dialog","tabId":123,"accept":true}
{"action":"dialog","tabId":123,"accept":true,"promptText":"texto"}
```

- Sem `accept`: só informa se há diálogo (`open`). Se a aba não responde e o diálogo abriu sem o conector observar, volta `open:null` e `unresponsive:true`.
- Com `accept`: responde ao diálogo (OK ou Cancelar). Use só quando o pedido mandar. O Grok Bot pede seu OK antes de aceitar diálogo que envia, apaga ou confirma algo.
- Limite do Chrome: só dá para responder a um diálogo que o conector viu abrir. Os detalhes de um diálogo que abriu antes também não aparecem. Nesses casos, quem fecha o diálogo é você.
- Enquanto um diálogo observado estiver aberto, a faixa de depuração continua, e some quando o diálogo fecha.

**Enviar arquivo (upload)**

```json
{"action":"upload","tabId":123,"selector":"input[type=file]","path":"~/Downloads/exame.pdf"}
{"action":"upload","tabId":123,"selector":"#anexos","paths":["~/a.pdf","~/b.png"]}
```

A ponte lê o arquivo do disco do Mac (caminho absoluto, ou começando com `~/`), até 10 MB por comando. A extensão coloca o arquivo no campo e confere os nomes (`names`, `sizes`). Isso só escolhe o arquivo. Enviar o formulário é outro passo. Também funciona dentro de `batch`.

Também existe `upload_file`, que escolhe o arquivo direto pelo caminho, sem a ponte ler o conteúdo (bom para arquivos grandes):

```json
{"action":"upload_file","tabId":123,"files":["/Users/voce/Downloads/exame.pdf"]}
{"action":"upload_file","tabId":123,"filePath":"/Users/voce/Downloads/exame.pdf","accept":"pdf"}
```

`files` (ou `filePath`) precisa ser o caminho absoluto do arquivo no Mac. Sem `selector`, ele procura os campos `input[type="file"]` da página e usa o último; `selector` escolhe um campo específico. Com vários campos, `accept` ajuda a escolher: `image` (ou `photo`, `foto`) prefere o campo que aceita imagem, e `document` (ou `pdf`, `doc`) prefere o que aceita PDF ou documento. A resposta traz `matchedInputs` (quantos campos achou) e `chosenAccept`. Se o site só cria o campo depois de clicar em Anexar, clique antes. Assim como `upload`, isso só escolhe o arquivo; enviar o formulário é outro passo.

**Senha salva no Chrome**

```json
{"action":"password_autofill","tabId":123}
{"action":"password_autofill","tabId":123,"selector":"#senha"}
```

A extensão não tem acesso às senhas salvas do Chrome, e nenhum comando lê, devolve ou grava senha. Esta ação faz o que você faria. Ela clica no campo de senha e, se o próprio Chrome oferecer a senha salva para o site, aceita a sugestão. O Enter só é enviado quando o Chrome já mostra a prévia da sugestão no campo. Sem sugestão, nada é enviado e o comando volta com `ok:false` e "o Chrome não ofereceu senha salva".

A resposta tem só `filled` (campo preenchido ou não), `autofilled` (marcado pelo Chrome), `usernameFilled` e `site`. Se o campo já estava preenchido, volta `alreadyFilled:true` sem mexer. Só em páginas http/https. Ela não envia o formulário.

## Dica: Google Docs

O Google Docs não se comporta como uma página comum.

- Para digitar no corpo do documento, use o seletor `.docs-texteventtarget-iframe` na ação `type`.
- O campo do título não é o corpo: clicar Enter no título não devolve o foco ao texto.
- A ação `click` (clique do DOM) costuma falhar nos menus. Prefira `mouse_move` e em seguida `mouse_click` — por exemplo no menu Arquivo (`#docs-file-menu`). Passe o mouse no item antes de clicar.
- A ação `eval` pode ser bloqueada pelo Trusted Types do Docs.
- Um documento em branco que nunca foi editado pode ainda não existir no Drive; nesse caso, "Mover para a lixeira" fica desabilitado.

Enquanto rodam ações de mouse, teclado ou print completo, o Chrome mostra a faixa "está depurando este navegador". É esperado e some quando a ação termina.

## Permissões (por que cada uma existe)

A extensão pede o mínimo para funcionar, mas o alcance é grande de propósito: ela precisa ler e clicar em qualquer aba aberta.

- **tabs** — listar abas, abrir um endereço e tirar print da aba visível
- **scripting** — ler o texto da página, clicar e preencher campos
- **storage** — lembrar se está ligada/desligada e guardar o token só neste computador
- **activeTab** — permissão auxiliar ao agir na aba
- **alarms** — acordar a extensão a cada ~30 segundos, caso o Chrome a adormeça enquanto ela está ligada
- **debugger** — necessária para digitar, clicar com o mouse de verdade, rolar, arrastar, atalhos de teclado, print da página inteira e, desde a 0.5.0, para perceber diálogos durante `click`, `fill`, `select_option` e `upload`
- **windows** — focar a janela da aba em que o agente vai agir
- **Acesso a todos os sites (`<all_urls>`)** — necessário para agir em qualquer página aberta e para falar com a ponte em `127.0.0.1`. Sem isso, o conector só funcionaria em um site fixo

## Licença

[MIT](LICENSE) — Copyright (c) 2026 Fabio Rieger.
