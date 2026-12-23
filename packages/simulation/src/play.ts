import { runFixture } from './smoke.ts'

const { player, moderator } = runFixture(Number(process.argv[2] ?? 1))
const end = moderator.events.at(-1)?.data
if (end?.type !== 'result') throw new Error('试局未结算')
console.log(JSON.stringify({
  game: '潮汐电台',
  controllers: moderator.members.map(({ seat, controller }) => ({ seat, controller })),
  outcome: end.result,
  firstSeatReplay: player(1).events.map(event => event.data.type),
  moderatorReplay: moderator.events.map(event => event.data.type),
}, null, 2))
