// Word list for the monitoring-centre code words (passcode phrase and duress
// phrase on the customer code sheet, e.g. "Blue Kettle" / "Paper Lantern").
//
// Owner: S2b (codes.js uses pickPhrase; tests: contractCodes.test.js).
//
// Invariants (checked by the tests):
//  - every word is a simple, family-friendly English noun or adjective a
//    homeowner can say to an operator over the phone without spelling it
//  - lowercase letters only, 3–10 characters, no duplicates across categories
//  - at least 250 words in total
// Pure: no DB, no network. `rng(max)` has crypto.randomInt's shape (an integer
// in [0, max)); the tests pass a seeded one.

const crypto = require('crypto');

const CATEGORIES = Object.freeze({
  sports: [
    'hockey', 'soccer', 'tennis', 'golf', 'rugby', 'cricket', 'baseball', 'basketball', 'football', 'volleyball',
    'bowling', 'skating', 'skiing', 'rowing', 'sailing', 'surfing', 'cycling', 'running', 'fencing', 'archery',
    'curling', 'lacrosse', 'badminton', 'softball', 'racing', 'diving', 'swimming', 'climbing', 'hiking', 'fishing',
    'kayak', 'canoe', 'paddle', 'goalie', 'puck', 'team', 'coach', 'medal', 'trophy', 'jersey',
    'helmet', 'skates', 'sneaker', 'referee', 'captain', 'marathon', 'relay', 'sprint', 'hurdle', 'javelin',
  ],
  animals: [
    'tiger', 'lion', 'bear', 'wolf', 'fox', 'deer', 'moose', 'elk', 'otter', 'beaver',
    'rabbit', 'squirrel', 'badger', 'falcon', 'eagle', 'hawk', 'owl', 'robin', 'sparrow', 'finch',
    'heron', 'crane', 'swan', 'goose', 'duck', 'penguin', 'dolphin', 'whale', 'shark', 'salmon',
    'trout', 'turtle', 'lizard', 'gecko', 'panda', 'koala', 'kangaroo', 'zebra', 'giraffe', 'camel',
    'llama', 'bison', 'buffalo', 'pony', 'horse', 'puppy', 'kitten', 'parrot', 'pelican', 'lobster',
    'crab', 'seal', 'walrus', 'raccoon', 'chipmunk', 'hedgehog', 'monkey', 'gorilla', 'leopard', 'cheetah',
    'jaguar', 'panther', 'cougar', 'coyote', 'husky', 'poodle', 'beagle', 'collie', 'terrier', 'spaniel',
  ],
  colours: [
    'amber', 'scarlet', 'crimson', 'violet', 'indigo', 'cobalt', 'azure', 'teal', 'emerald', 'jade',
    'lime', 'gold', 'silver', 'bronze', 'copper', 'ivory', 'pearl', 'coral', 'ruby', 'sapphire',
    'maroon', 'magenta', 'navy', 'purple', 'yellow', 'green', 'blue', 'red', 'pink', 'brown',
    'white', 'black', 'grey', 'tan', 'beige', 'khaki', 'plum', 'rose', 'lilac', 'mauve',
  ],
  foods: [
    'apple', 'banana', 'cherry', 'mango', 'peach', 'pear', 'grape', 'melon', 'berry', 'lemon',
    'orange', 'kiwi', 'papaya', 'coconut', 'walnut', 'almond', 'peanut', 'pecan', 'honey', 'maple',
    'sugar', 'candy', 'cookie', 'muffin', 'waffle', 'pancake', 'bagel', 'pretzel', 'pizza', 'pasta',
    'noodle', 'taco', 'burrito', 'salad', 'soup', 'bread', 'butter', 'cheese', 'yogurt', 'pickle',
    'pepper', 'garlic', 'ginger', 'basil', 'mint', 'cocoa', 'coffee', 'toffee', 'caramel', 'vanilla',
    'cinnamon', 'nutmeg', 'biscuit', 'cupcake', 'donut', 'popcorn', 'cereal', 'oatmeal', 'raisin', 'carrot',
    'potato', 'tomato', 'onion', 'celery', 'pumpkin', 'squash', 'radish', 'lettuce', 'spinach', 'cabbage',
    'turnip', 'mushroom', 'avocado', 'olive', 'mustard', 'ketchup', 'jelly', 'pudding', 'sundae', 'sherbet',
  ],
  weather: [
    'sunny', 'cloudy', 'rainy', 'snowy', 'windy', 'stormy', 'breezy', 'misty', 'foggy', 'frosty',
    'chilly', 'balmy', 'humid', 'thunder', 'lightning', 'rainbow', 'sunshine', 'blizzard', 'drizzle', 'hail',
    'sleet', 'cyclone', 'tornado', 'monsoon', 'breeze', 'gust', 'cloud', 'frost', 'snowflake', 'icicle',
    'sunrise', 'sunset', 'twilight', 'autumn', 'winter', 'spring', 'summer', 'moonlight', 'starlight', 'dawn',
  ],
  objects: [
    'anchor', 'basket', 'bottle', 'bucket', 'button', 'candle', 'camera', 'compass', 'hammer', 'kettle',
    'ladder', 'lantern', 'magnet', 'marble', 'mirror', 'needle', 'pencil', 'pillow', 'pocket', 'puzzle',
    'ribbon', 'rocket', 'saddle', 'shovel', 'teapot', 'ticket', 'trumpet', 'violin', 'guitar', 'piano',
    'drum', 'banjo', 'flute', 'wagon', 'wheel', 'window', 'zipper', 'blanket', 'carpet', 'curtain',
    'feather', 'jacket', 'mitten', 'scarf', 'sweater', 'boot', 'sandal', 'umbrella', 'wallet', 'whistle',
    'kite', 'balloon', 'crayon', 'chalk', 'eraser', 'notebook', 'stapler', 'toaster', 'blender', 'spoon',
    'fork', 'plate', 'mug', 'jar', 'vase', 'clock', 'watch', 'lamp', 'radio', 'telescope',
    'video', 'games', 'pixel', 'robot', 'rocker', 'hammock', 'tractor', 'bicycle', 'scooter', 'trolley',
  ],
  places: [
    'harbour', 'island', 'meadow', 'valley', 'canyon', 'river', 'lake', 'ocean', 'beach', 'forest',
    'jungle', 'desert', 'prairie', 'tundra', 'glacier', 'volcano', 'mountain', 'hill', 'cliff', 'cave',
    'garden', 'orchard', 'vineyard', 'village', 'castle', 'cottage', 'cabin', 'lodge', 'bridge', 'tower',
    'windmill', 'farm', 'barn', 'market', 'bakery', 'library', 'museum', 'theatre', 'stadium', 'arena',
    'park', 'campus', 'chapel', 'abbey', 'temple', 'palace', 'plaza', 'avenue', 'boulevard', 'highway',
    'trail', 'path', 'summit', 'lagoon', 'bay', 'cove', 'reef', 'delta', 'marsh', 'creek',
    'brook', 'pond', 'waterfall', 'geyser', 'oasis', 'dune', 'lighthouse', 'harbor', 'canal', 'fjord',
  ],
});

// Flat list, in category order. Frozen so a caller can't accidentally shrink
// the pool the generator draws from.
const WORDS = Object.freeze(Object.values(CATEGORIES).flat());

function capitalise(w) {
  return w.charAt(0).toUpperCase() + w.slice(1);
}

function pickWord(rng) {
  return WORDS[rng(WORDS.length)];
}

/**
 * Two distinct capitalised words, e.g. "Blue Kettle". Pure given rng.
 * @param {(max: number) => number} [rng] crypto.randomInt-shaped
 * @returns {string}
 */
function pickPhrase(rng = crypto.randomInt) {
  const first = pickWord(rng);
  let second = pickWord(rng);
  let guard = 0;
  while (second === first && guard < 100) {
    second = pickWord(rng);
    guard += 1;
  }
  return `${capitalise(first)} ${capitalise(second)}`;
}

module.exports = { WORDS, CATEGORIES, pickPhrase, pickWord, capitalise };
