// Placeholder prose for the review desk's mock (Phase 3.1). Written for testing; not part of any
// book. Two versions of one chapter: v2 is v1 with Joe's v1 edit applied and the agent's revisions.

export const V1 = `# Chapter Four

## The Chapel at Low Tide

*Placeholder prose, written to test the review desk. Not part of the book.*

Ysolde had not meant to keep the ring. It was simply that her hand, which no longer felt the cold, had never learned to feel its absence either. She turned it once on her finger, the way she used to turn it when she was thinking, and found that she was not thinking of anything at all.

The chapel stood at the end of the causeway, where the sea came up twice a day and took the road away. At low tide the stones were black and wet and smelled of weed, and the gulls walked on them as if they had paid for the ground. At high tide the chapel was an island, and nobody came.

It was low tide now. That was the trouble.

Corwin stood in the chapel doorway with the rain behind him, breathing hard and heavily, which she noticed chiefly because she did not. His coat was soaked through at the shoulders. He had run the last of the causeway; she could tell from the mud on his boots, splashed up to the knee in long grey tongues.

"You came," he said.

"I was passing," she said, which was a lie, and they both let it stand because the truth was longer.

The lantern guttered. He looked at her hands the way a man looks at a letter he already knows by heart, and she put them behind her back, which was childish, and which she did anyway.

"You kept it," he said.

"I forgot to take it off."

"For six years."

"I have had a great deal on my mind," Ysolde said. "Being dead takes up more time than you would think."

He laughed, and then stopped laughing, as if he had been caught at something. The rain went on behind him. Somewhere out on the flats a curlew called twice and was quiet.

---

There is a kind of silence that belongs only to churches, and the chapel had kept it even after the roof went. It was the silence of a place that expects to be listened to. Ysolde had grown used to it. She had sat in it through six winters, through storms that took the glass out of the east window and through summers when the tourists came across at low water and stood in the nave and said *how atmospheric* and took photographs of the wrong things.

None of them had seen her. Corwin saw her. That was the second trouble, and it was a larger one than the tide.

"I heard you in the village," he said. "They said there was a light out here at night. They said it was smugglers, or kids, or the old woman from the post office who still comes out to put flowers on the step."

"It is the old woman from the post office," Ysolde said. "Most nights."

"And the other nights?"

She did not answer. The lantern guttered again, and she thought, irritably, that she ought to find a better one, and then remembered that she could not carry anything heavier than a ring.

> Whoever keeps the light at Low Tide keeps the promise made there.

The words were cut into the lintel above the door, half worn away. She had read them every day for six years and never once thought they applied to her.

She had tried, in the first year, to leave. She had walked to the end of the causeway at low water, past the iron post with the tide marks painted on it, and found that the road simply stopped being a road under her feet. It did not hurt. It was more like reaching the end of a sentence and discovering there was no more paper. She had stood there a long while, looking at the lights of the village across the flats, the window of the bakery and the blue sign of the garage and the yellow square of her mother's kitchen, and then she had turned round and gone back to the chapel, because there was nowhere else for the sentence to go.

In the second year she had stopped counting the days, and in the third she had started again, because it turned out that not counting was worse. She counted tides instead. Two a day, near enough, though they slipped a little later each time, like a clock that would never be set right. By her reckoning it had been four thousand, three hundred and some tides. She had lost the exact number one February in a storm and never found it again.

She knew the chapel better than she had ever known anything. She knew which flagstone rocked when the wind came from the north, and which corner the swallows used, and where the old woman from the post office sat when she came, on the second pew from the front, on the left, with her handbag on her knees as if someone might take it. The old woman talked, sometimes, to nobody in particular. Ysolde had learned a great deal about the village that way: who had married, who had moved to the city, whose son had come home from the rigs with a different accent and a new truck. She had learned that her own mother had died in the fourth winter, peacefully, in the yellow kitchen, and she had sat in the chapel all that night and waited to feel something, and felt only the tide coming in.

*She is not here,* the old woman had said, at the end of that week, to the empty nave. *I looked. I thought she might be. But she is not here.*

Ysolde had wanted very much to answer. She had not known how.

---

Corwin came in out of the rain at last and sat on the end of the nearest pew, which creaked under him in a way that pews never creaked under her. He put his elbows on his knees and looked at the floor between his boots.

"I should have come sooner," he said.

"You should not have come at all. The tide turns in an hour."

"I know when the tide turns. I grew up here, same as you."

"Then you know what happens to people who are still on the causeway when it does."

He looked up. His face was older than she remembered, and kinder, and more tired. There was grey at his temples that had not been there. She found she wanted very much to touch it, and kept her hands behind her back.

"I know what happened to you," he said.

The curlew called again, nearer. The rain thinned, and through the empty window she could see the line of the sea, flat and pale, waiting.

"Then you know why you should go," she said.

He did not go. He sat on the pew with the water running off his coat, and after a while he began to talk, the way he used to talk when they were young and the evenings were long: about the boat his brother had bought and then sunk, about the new road, about the dog he had now, which was stupid and loyal and afraid of gulls. She listened. It was easy to listen. It was the easiest thing she had done in six years.

When he stopped, the light had changed. The sea was nearer.

"I have to tell you something," he said, "and then I will go, I promise."

"Tell me from the door, then."

He stood. He went to the door and stood in it, as he had at the beginning, with the grey light behind him now instead of the rain, and he turned the brim of his hat round in his hands.

"I was on the causeway that night," he said. "I saw the tide coming. I could have reached you."

She had known. Of course she had known. The dead know a great many things they would rather not.

"I know," she said.

"I did not," he said. "I was afraid."

The ring was very heavy on her hand. She took it off, at last, and held it out on her open palm, and he looked at it and did not move.

"Then take this," she said, "and go home before the water does what you were afraid of."

He came back across the floor, slowly, as if the stones might give way. He took the ring from her palm. His fingers were warm; she felt them, which she had not expected, and which frightened her more than anything had in six years.

Outside, the first thin edge of the sea slid over the causeway stones and kept coming.
`;

/** Joe's edit on v1: he cut "and heavily" (the doubled word). */
export const V1_EDITED = V1.replace('breathing hard and heavily, which', 'breathing hard, which');

/** v2: his edit applied, a lantern cut (comment 1), the doorway exchange warmed (comment 2), and other revisions. */
export const V2 = V1_EDITED.replace(
  'The lantern guttered. He looked at her hands the way a man looks at a letter he already knows by heart, and she put them behind her back, which was childish, and which she did anyway.',
  'He looked at her hands the way a man looks at a letter he already knows by heart, and she put them behind her back, which was childish, and which she did anyway.',
)
  .replace('"I was passing," she said, which was a lie, and they both let it stand because the truth was longer.', '"I was passing," she said, which was a lie, and he smiled at it the way he used to, and they both let it stand because the truth was longer.')
  .replace('The curlew called again, nearer. The rain thinned,', 'The curlew called again, nearer, and then a third time, as if it had something to add. The rain thinned,')
  .replace('which was stupid and loyal and afraid of gulls', 'which was stupid and loyal and afraid of gulls, and which he had named, for reasons he would not explain, Bishop')
  .replace('Outside, the first thin edge of the sea slid over the causeway stones and kept coming.', 'Outside, the first thin edge of the sea slid over the causeway stones, quiet as a held breath, and kept coming.');

export const ORPHAN = `# Issue 8 · The Waiting Room

*Placeholder text for testing the review desk.*

The goblin auctioneer opened his ledger at the usual page and found that someone had been there before him. Three entries were crossed out in a hand that was not his, and a fourth was added in green ink: *one replica blade, slightly cursed, reserve not met.*

He did not own any green ink.

---

By noon the queue reached the bank. By one it reached the mailbox, and the mailbox was not pleased.
`;
