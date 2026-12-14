import 'dotenv/config';
import { Client, GatewayIntentBits, PermissionFlagsBits } from 'discord.js';
import { db } from '../db.js';
import { setColoredDisplayNick } from '../auth.js';

const OWNER_DISCORD_ID = '1237145501950808124';

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

const canUseSetNick = (source) => {
  const userId = source.author?.id || source.user?.id;
  if (userId === OWNER_DISCORD_ID) return true;

  const roleId = process.env.DISCORD_SET_NICK_ROLE_ID;
  const member = source.member;
  const perms = source.memberPermissions || member?.permissions;

  return Boolean(
    (roleId && member?.roles?.cache?.has(roleId)) ||
      perms?.has(PermissionFlagsBits.Administrator)
  );
};

const hasAdminRole = (interaction) => {
  const userId = interaction.user?.id;
  if (userId === OWNER_DISCORD_ID) return true;

  const roleId = process.env.DISCORD_ADMIN_ROLE_ID;
  return Boolean(
    (roleId && interaction.member?.roles?.cache?.has(roleId)) ||
      interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)
  );
};

client.on('messageCreate', async (message) => {
  if (message.author.bot || !message.guild) return;
  const match = message.content.match(/^set\s+nick\s+(\S+)\s+(.+)$/i);
  if (!match) return;

  if (!canUseSetNick(message)) {
    return void message.reply('Sem permissão.');
  }

  const [, accountId, rawNick] = match;
  const found = db.prepare('SELECT id FROM accounts WHERE id=?').get(accountId);
  if (!found) {
    return void message.reply('Conta do jogo não encontrada.');
  }

  const coloredNick = rawNick.trim().slice(0, 128);
  if (!coloredNick) {
    return void message.reply('Nick inválido.');
  }

  setColoredDisplayNick(accountId, coloredNick);
  return void message.reply(`Nick colorido atualizado para a conta \`${accountId}\`.`);
});

client.on('interactionCreate', async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  const admin = hasAdminRole(interaction);
  const canSetNick = canUseSetNick(interaction);

  try {
    // Este comando é executado no Discord, mas altera o display_nick salvo do jogo.
    // Deliberadamente não usa nickSchema: a regra do APK não se aplica ao Discord.
    if (interaction.commandName === 'setnick') {
      if (!canSetNick) {
        return interaction.reply({ content: 'Sem permissão.', ephemeral: true });
      }

      const accountId = interaction.options.getString('id', true);
      const nickFromDiscord = interaction.options.getString('novo_nome', true).trim().slice(0, 128);
      const found = db.prepare('SELECT id FROM accounts WHERE id=?').get(accountId);

      if (!found) {
        return interaction.reply({ content: 'Conta do jogo não encontrada.', ephemeral: true });
      }

      // O Discord aceita tags de cor, caracteres especiais e nomes longos neste comando.
      // A validação de 4–12 e bloqueio de <, > e # fica somente no fluxo do APK.
      setColoredDisplayNick(accountId, nickFromDiscord);
      return interaction.reply({ content: 'Nick colorido atualizado.', ephemeral: true });
    }

    if (!admin) {
      return interaction.reply({ content: 'Sem permissão.', ephemeral: true });
    }

    if (interaction.commandName === 'addgemas') {
      const id = interaction.options.getString('id', true);
      const amount = interaction.options.getInteger('quantidade', true);
      const result = db.prepare('UPDATE accounts SET gems=gems+? WHERE id=?').run(amount, id);

      if (!result.changes) {
        return interaction.reply({ content: 'Conta não encontrada.', ephemeral: true });
      }

      return interaction.reply(`Gemas adicionadas à conta ${id}.`);
    }

    if (interaction.commandName === 'ban' || interaction.commandName === 'unban') {
      const id = interaction.options.getString('id', true);
      const result = db
        .prepare('UPDATE accounts SET banned=?,ban_reason=? WHERE id=?')
        .run(
          interaction.commandName === 'ban' ? 1 : 0,
          interaction.commandName === 'ban'
            ? interaction.options.getString('motivo', true)
            : null,
          id
        );

      if (!result.changes) {
        return interaction.reply({ content: 'Conta não encontrada.', ephemeral: true });
      }

      return interaction.reply('Operação concluída.');
    }

    if (interaction.commandName === 'add-torneio') {
      return interaction.reply(
        'Use a API para enviar banner, rounds, prêmios e demais campos; o comando foi autorizado.'
      );
    }

    if (interaction.commandName === 'add-torneio-classico') {
      return interaction.reply(
        'Use a API para enviar banner, rounds, prêmios e demais campos; o comando foi autorizado.'
      );
    }
  } catch (error) {
    const message = error.message || 'Erro ao executar comando.';
    if (interaction.replied || interaction.deferred) {
      return interaction.followUp({ content: message, ephemeral: true });
    }
    return interaction.reply({ content: message, ephemeral: true });
  }
});

client.login(process.env.DISCORD_TOKEN);
