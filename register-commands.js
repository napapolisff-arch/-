import 'dotenv/config';
import { REST, Routes, SlashCommandBuilder } from 'discord.js';

const commands = [
  new SlashCommandBuilder()
    .setName('setnick')
    .setDescription('Define nick colorido usando o ID do jogo')
    .addStringOption((opt) =>
      opt.setName('id').setDescription('ID da conta no jogo').setRequired(true)
    )
    .addStringOption((opt) =>
      opt.setName('cor').setDescription('Cor ex: red, blue, #ff0000').setRequired(true)
    )
    .addStringOption((opt) =>
      opt.setName('nome').setDescription('Nome do jogador').setRequired(true)
    ),

  new SlashCommandBuilder()
    .setName('unsetnick')
    .setDescription('Remove nick colorido usando o ID do jogo')
    .addStringOption((opt) =>
      opt.setName('id').setDescription('ID da conta no jogo').setRequired(true)
    ),

  new SlashCommandBuilder()
    .setName('ban')
    .setDescription('Bane uma conta usando o ID do jogo')
    .addStringOption((opt) =>
      opt.setName('id').setDescription('ID da conta no jogo').setRequired(true)
    )
    .addStringOption((opt) =>
      opt.setName('motivo').setDescription('Motivo do ban').setRequired(false)
    ),

  new SlashCommandBuilder()
    .setName('unban')
    .setDescription('Remove o ban usando o ID do jogo')
    .addStringOption((opt) =>
      opt.setName('id').setDescription('ID da conta no jogo').setRequired(true)
    ),

  new SlashCommandBuilder()
    .setName('deletcont')
    .setDescription('Apaga uma conta usando o ID do jogo')
    .addStringOption((opt) =>
      opt.setName('id').setDescription('ID da conta no jogo').setRequired(true)
    ),

  new SlashCommandBuilder()
    .setName('resetcont')
    .setDescription('Reseta uma conta usando o ID do jogo para fish-player')
    .addStringOption((opt) =>
      opt.setName('id').setDescription('ID da conta no jogo').setRequired(true)
    ),
].map((cmd) => cmd.toJSON());

const token = process.env.DISCORD_TOKEN;
const clientId = process.env.DISCORD_CLIENT_ID || process.env.CLIENT_ID;
const guildId = process.env.DISCORD_GUILD_ID || process.env.GUILD_ID;

if (!token || !clientId) {
  console.error('Falta DISCORD_TOKEN ou DISCORD_CLIENT_ID no ambiente.');
  process.exit(1);
}

const rest = new REST({ version: '10' }).setToken(token);
const route = guildId
  ? Routes.applicationGuildCommands(clientId, guildId)
  : Routes.applicationCommands(clientId);

await rest.put(route, { body: commands });
console.log('Comandos slash registados com sucesso.');
