export function botChannelEnabled(): boolean {
  return process.env.GIAN_BOT_CHANNEL_V1 !== '0';
}
