# Serviço do Godmode

Worker da Cloudflare que guarda os áudios (R2) e gera o feed RSS lido por Spotify, Apple e outras plataformas.
O painel (`../dashboard.html`) grava os dados no Firestore; o serviço só lê.

- `/feed.xml`: episódios marcados como **abertos**, no ar, com áudio copiado. O agendamento vale no horário de Brasília.
- `/audio/…` e `/capa/…`: arquivos. O áudio de episódio não aberto responde 403.
- `/admin/…`: usado pelo painel, exige o login da conta de administrador.

## Instalar

1. No painel da Cloudflare, ativar o R2 e criar o bucket `godmode-audios`.
2. Em Workers, importar este repositório com a pasta raiz `servico`. O comando de publicação é `npx wrangler deploy`.
3. No painel do Godmode, abrir "Dados do programa e endereço do serviço", colar o endereço do Worker e preencher os campos.

As regras do Firestore precisam deixar o administrador gravar em `config/feed` e todos lerem esse documento.

## Antes de redirecionar o Spotify

1. Trazer os episódios que só estão no feed atual ("Buscar novos episódios").
2. Clicar em "Ligar aos episódios do Spotify", para não aparecerem duplicados.
3. Marcar os abertos e clicar em "Copiar áudios dos abertos".
4. Conferir `/feed.xml` em um validador de podcast.
5. Trocar os links de áudio que ainda apontam para `anchor.fm`, porque podem parar de funcionar.

Testes: `npm test`.
