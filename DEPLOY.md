# Implantação

Este pacote sobe a API HTTP/SQLite atrás de HTTPS automático. Ele não contém tokens reais e não implementa o servidor Photon/Quantum binário.

## Render Web Service

No Render, crie um **Web Service** apontando para esta pasta. Use `npm ci` em **Build Command** e `npm start` em **Start Command**. Configure `NODE_ENV=production`, `ENABLE_LOCAL_AUTH=true` para este APK privado/controlado, `JWT_SECRET` com pelo menos 32 caracteres aleatórios, `DATABASE_FILE=./data/stumble.db` e `CORS_ORIGIN` com a origem real do website. Configure o health check como `/health`.

O código usa automaticamente a variável `PORT` fornecida pelo Render e escuta em `0.0.0.0`; não defina uma porta fixa no painel. Se o jogo precisar do transporte em tempo real próprio, o WebSocket é servido pelo mesmo Web Service em `/v1/realtime`; no cliente HTTPS use `wss://stumble-fish-backend-1.onrender.com/v1/realtime?...`. O Render não exige um serviço separado para WebSocket, mas instâncias gratuitas podem dormir e interromper conexões ociosas.

O filesystem do plano gratuito é efêmero. Para preservar contas e sessões, use um Persistent Disk disponível no seu plano e altere `DATABASE_FILE` para o caminho montado, por exemplo `/app/data/stumble.db`; sem isso, o endpoint pode funcionar, mas os dados podem ser perdidos após reinício/deploy.

## 1. Servidor e DNS

Use um servidor Linux com Docker e Docker Compose. Crie um registro DNS `A` apontando `api.seudominio.com` para o IP público do servidor. Libere as portas TCP 80 e 443.

## 2. Configuração

Copie `.env.example` para `.env`, defina `DOMAIN=api.seudominio.com` no ambiente do Compose e troque todos os segredos de produção. Nunca publique o `.env`.

## 3. Inicialização

```bash
DOMAIN=api.seudominio.com docker compose up -d --build
curl https://api.seudominio.com/health
```

O Caddy solicita e renova o certificado TLS automaticamente. O SQLite fica no volume `backend_data`.

## 4. Discord

Preencha no `.env` `DISCORD_TOKEN`, `DISCORD_GUILD_ID`, `DISCORD_ADMIN_ROLE_ID` e `DISCORD_SET_NICK_ROLE_ID`. Registre os comandos com `node src/discord/register-commands.js` em um ambiente com as dependências instaladas.

## 5. APK e Photon

A URL HTTP só funciona se o APK usar esse endpoint. Se a URL estiver compilada no APK, será necessário alterar a configuração e recompilar o APK autorizado. Partidas reais também precisam de um servidor Photon/Quantum LoadBalancing compatível, AppId, região, cluster, autenticação e plugin de sala. Esses itens não podem ser inventados nem substituídos pelo Caddy ou pelo SQLite.
