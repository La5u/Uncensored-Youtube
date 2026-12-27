const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const rules = require("../src/rules");
const data = require("../src/rules-data");
const compiler = require("../src/rules-compiler");

assert.deepStrictEqual(
  rules.ALLOWED_WORDS.filter((word) => !Object.values(data.WORD_ROLES).flat().includes(word)),
  []
);
assert.deepStrictEqual(
  rules.DETERMINISTIC_RULES.flatMap((rule) => rule.candidates)
    .filter((word) => data.WORD_ROLES.RECOGNITION_ONLY.includes(word)),
  []
);
assert.ok(rules.RULE_WORDS.every((word) => rules.ALLOWED_WORDS.includes(word)));
assert.deepStrictEqual(
  rules.ALLOWED_WORDS.filter((word) => !rules.RULE_WORDS.includes(word)),
  ["fuckery", "shitheads", "cocksucker", "dickheads", "dickwad", "twats",
    "slutty", "cripple", "clit", "bitchy", "tranny", "retard", "retarded",
    "cuntskeleton", "sluts", "fuckable", "clusterfuck", "dipshits", "fuckup",
    "nigger", "faggot", "blowjob", "fucko", "midget", "fags", "fuckwit"
  ]
);
assert.ok(data.NOT_CENSORED_WORDS.includes("dick"));
assert.ok(data.NOT_CENSORED_WORDS.includes("pissing"));
assert.ok(rules.ALLOWED_WORDS.includes("faggot"));
assert.strictEqual(data.NOT_CENSORED_WORDS.includes("faggot"), false);
assert.strictEqual(data.NOT_CENSORED_WORDS.includes("fuck"), false);
assert.strictEqual(data.NOT_CENSORED_WORDS.includes("fuckface"), false);
assert.deepStrictEqual(
  data.NOT_CENSORED_WORDS.filter((word) => rules.ALLOWED_WORDS.includes(word)),
  []
);
assert.strictEqual(rules.ALLOWED_WORDS.includes("fuckface"), false);
assert.deepStrictEqual(
  ["dickshit", "chickenshit", "dickgirl", "sissy", "faggots", "dogshit", "chinaman",
    "trannies", "genderfuck", "shemale", "shitshow", "shitballs", "cunty", "spick", "shat"]
    .filter((word) => rules.ALLOWED_WORDS.includes(word)),
  []
);
const deterministicWords = rules.DETERMINISTIC_RULES
  .flatMap((rule) => rule.candidates.flatMap((candidate) => candidate.split(/\s+/)));
assert.deepStrictEqual(deterministicWords.filter((word) => !rules.RULE_WORDS.includes(word)), []);
const authoredRuleWords = new Set(deterministicWords.concat(
  data.RULE_GROUPS.frames.flatMap((group) => group.patterns
    .flatMap((value) => compiler.compileFramePattern(value).rule.candidates))
));
assert.deepStrictEqual(rules.RULE_WORDS.filter((word) => !authoredRuleWords.has(word)), []);

const wildcardSlots = rules.applyDeterministicRules("[__] and [__] so", { trace: true });
assert.strictEqual(wildcardSlots.text, "[__] and shit so");
const spacedWildcardSlots = rules.applyDeterministicRules("[ __ ] and [ __ ] so");
assert.strictEqual(spacedWildcardSlots.text, wildcardSlots.text);
assert.deepStrictEqual(wildcardSlots.replacements.map(({ tokenIndex, tokenSpan }) =>
  [tokenIndex, tokenSpan]), [[1, 1]]);
assert.ok(wildcardSlots.trace.every((slot) => slot.alternatives.every((alternative) =>
  alternative.rule.template !== "* and [__] so")));
const visibleWildcard = rules.applyDeterministicRules("well and [__] so");
assert.strictEqual(visibleWildcard.text, "well and shit so");
assert.strictEqual(visibleWildcard.replacements[0].rule.template, "* and [__] so");
// Wildcards never consume a blank or delete visible text, for every deployed wildcard rule.
for (const rule of rules.DETERMINISTIC_RULES.filter(({ template }) => template.includes("*"))) {
  const base = rule.template.replace(/^\^|\$$/g, "").trim();
  for (const filler of ["xx", "[__]"]) {
    const input = base.replace(/\*/g, filler);
    const visible = input.replace(/\[__\]/g, " ").toLowerCase().match(/[\p{L}\p{N}']+/gu) || [];
    const words = rules.applyDeterministicRules(input).text.toLowerCase();
    let at = 0;
    for (const word of visible) {
      at = words.indexOf(word, at);
      assert.notStrictEqual(at, -1, `${rule.template} deleted "${word}" from "${input}"`);
      at += word.length;
    }
  }
}
// A literal [__] in a template (`a [fucking] [__].`) matches one blank and leaves it open: only the
// other blank is a replacement. Single-blank rules never fill a blank next to another blank, so the
// kept blank stays open for Whisper. Wildcards still never consume a blank (`[__] and [__] so` above).
// Kept blanks are intended product output here, unlike filled-slot expectations elsewhere.
const assertText = (input, expected, options) =>
  assert.strictEqual(rules.applyDeterministicRules(input, options).text, expected);
const keptBlank = rules.applyDeterministicRules("a [__] [__].", { trace: true });
assert.strictEqual(keptBlank.text, "a fucking [__].");
assert.deepStrictEqual(keptBlank.replacements.map(({ tokenIndex, tokenSpan, word }) =>
  [tokenIndex, tokenSpan, word]), [[0, 1, "fucking"]]);
assert.deepStrictEqual(keptBlank.trace.map((slot) => slot.winner && slot.winner.rule.template),
  ["a [__] [__].", null]);
assert.strictEqual(keptBlank.trace[1].alternatives.length, 0);
assertText("a [__] [__].", "a [__] [__].", { disabledRuleTemplate: "a [__] [__]." });
assertText("A [__] [__].", "A fucking [__].");
assertText("what a [ __ ] [ __ ].", "what a fucking [__].");
// near-misses and visible text: a third blank, a missing period or a visible word never loses text.
assertText("a [__] [__] [__].", "a [__] [__] [__].");
assertText("a [__] [__] ass.", "a [__] [__] ass.");
assertText("a [__] [__] Scantron", "a fucking [__]. Scantron");
assertText("you [__] [__].", "you fucking [__].");
assertText("your [__] [__] ass.", "your [__] [__] ass.");
assertText("a [__] word.", "a fucking word.");
// The kept blank is never filled as a literal `__`.
assert.ok(rules.DETERMINISTIC_RULES.every((rule) => rule.candidates.every((word) => !word.includes("_"))));
// Terminal syntax must not silently override authored rule priorities. A narrow swap of
// `which is [bullshit]$` ahead of `which is [fucking]` cost 18 correct archive slots; keep authored order.
const terminalWhich = rules.applyDeterministicRules("which is [__]", { trace: true });
assert.strictEqual(terminalWhich.text, "which is fucking");
assert.strictEqual(terminalWhich.trace[0].winner.rule.template, "which is [__]");

const examples = [
  ["which is [__] nonsense", "which is fucking nonsense"],
  ["holy [__]", "holy shit"],
  ["the [__] face", "the fucking face"],
  ["I can't do [__]", "I can't do shit"],
  ["the [__] is this", "the fuck is this"],
  ["Holy [__] I nearly fell.", "Holy shit. I nearly fell."],
  ["for [__] sake", "for fuck's sake"],
  ["[__] yeah.", "fuck yeah."],
  ["Stop. [__] you!", "Stop. Fuck you!"],
  ["Wait? [__] you.", "Wait? Fuck you."],
  ["[__] me", "fuck me"],
  ["Are you [__] me?", "Are you shitting me?"],
  ["You gotta be [__] me.", "You gotta be shitting me."],
  ["Don't [__] me.", "Don't fuck me."],
  ["[__] all of you.", "fuck all of you."],
  ["[__] outta here.", "fuck outta here."],
  ["[__] you, I quit.", "fuck you, I quit."],
  ["[__] you too.", "fuck you too."],
  ["[__] you doing here?", "fuck you doing here?"],
  ["what the [__]", "what the fuck"],
  ["What the [__] you doing?", "What the fuck you doing?"],
  ["[__] it, I'm going.", "fuck it, I'm going."],
  ["[__] it. I'm going.", "fuck it. I'm going."],
  ["Yeah, [__] it.", "Yeah, fuck it."],
  ["I'll [__] it.", "I'll fuck it."],
  ["Just say [__] it.", "Just say fuck it."],
  ["Oh [__] me.", "Oh fuck me."],
  ["Are you [__] kidding me?", "Are you fucking kidding me?"],
  ["I have no [__] idea.", "I have no fucking idea."],
  ["Did you see that [__] work?", "Did you see that shit work?"],
  ["I did that [__] so we could leave.", "I did that shit so we could leave."],
  ["[__] you I'm leaving.", "fuck you I'm leaving."],
  ["I don't want any of that [__].", "I don't want any of that shit."],
  ["Kick the [__] out of him.", "Kick the shit out of him."],
  ["You look like [__]", "You look like shit"],
  ["You don't know [__]", "You don't know shit"],
  ["You don't know [__] about me", "You don't know shit about me"],
  ["quit [__]", "quit fucking"],
  ["is the kind of [__]", "is the kind of shit"],
  ["[__] question", "fucking question"],
  ["[__] phone", "fucking phone"],
  ["the [__] are you", "the fuck are you"],
  ["you [__] kidding", "you fucking kidding"],
  ["no [__] way", "no fucking way"],
  ["Please [__] control yourself.", "Please fucking control yourself."],
  ["This is [__] interesting.", "This is fucking interesting."],
  ["I do not [__] trust them.", "I do not fucking trust them."],
  ["Same [__], different day.", "Same shit, different day."],
  ["[__] just got real.", "shit just got real."],
  ["If [__] goes south, leave.", "If shit goes south, leave."],
  ["They kicked the [__] out of it.", "They kicked the shit out of it."],
  ["This is too [__] much.", "This is too fucking much."],
  ["Stay right [__] here.", "Stay right fucking here."],
  ["This is [__], and you know it.", "This is bullshit, and you know it."],
  ["Where is the [__] milk?", "Where is the fucking milk?"],
  ["Are you [__] psychic?", "Are you fucking psychic?"],
  ["I [__] despise it.", "I fucking despise it."],
  ["Do not [__] steal it.", "Do not fucking steal it."],
  ["Get to the [__] point.", "Get to the fucking point."],
  ["Oh [__], wait!", "Oh shit, wait!"],
  ["[__] that dude.", "fuck that dude."],
  ["I have something to [__] say.", "I have something to fucking say."],
  ["They did some magic [__].", "They did some magic shit."],
  ["Ah [__] this game.", "Ah fuck this game."],
  ["We can figure [__] out.", "We can figure shit out."],
  ["He tried to [__] slap me.", "He tried to bitch slap me."],
  ["I can't see [__]", "I can't see shit"],
  ["Cut the [__]", "Cut the shit"],
  ["Don't lose your [__]", "Don't lose your shit"],
  ["I might lose my [__]", "I might lose my shit"],
  ["Enough of this [__]", "Enough of this shit"],
  ["piece of [__]", "piece of shit"],
  ["write this [__] down", "write this shit down"],
  ["stole my [__]", "stole my shit"],
  ["[__] you all", "fuck you all"],
  ["the biggest crock of [__].", "the biggest crock of shit."],
  ["shut the [__] up", "shut the fuck up"],
  ["Shut the [__] up", "Shut the fuck up"],
  ["scared the [__] out of me", "scared the shit out of me"],
  ["the rotten [__] of a roadkill skunk", "the rotten asshole of a roadkill skunk"],
  ["that is weird [__] up", "that is weird fucked up"],
  ["this is a [__] up situation", "this is a fucked up situation"],
  ["get your [__] up", "get your shit up"],
  ["this [__] was everywhere", "this shit was everywhere"],
  ["finish this [__] now", "finish this shit now"],
  ["some [__] sick joke", "some fucking sick joke"],
  ["do not [__] with me", "do not fuck with me"],
  ["eat [__] and die", "eat shit and die"],
  ["who gives a [__] about that", "who gives a shit about that"],
  ["Maybe magic or some [__] like that", "Maybe magic or some shit like that"],
  ["That piece of [__] I warned you about", "That piece of shit. I warned you about"],
  ["Go take a [__] and leave", "Go take a shit and leave"],
  ["Oh [__] this is bad", "Oh fuck this is bad"],
  ["There is [__] in my shoe", "There is shit in my shoe"],
  ["This is really [__] strange", "This is really fucking strange"],
  ["She called me an ugly [__]", "She called me an ugly bitch"],
  ["We don't do [__] like that here", "We don't do shit like that here"],
  ["[__] are you serious?", "fuck are you serious?"],
  ["Oh [__] the door is open", "Oh shit the door is open"],
  ["[__] there was no warning", "shit there was no warning"],
  ["I can't believe this [__] happened", "I can't believe this shit happened"],
  ["Oh [__] oh my god", "Oh shit oh my god"],
  ["Oh [__] off already", "Oh fuck off already"],
  ["Put a [__] warning on it", "Put a fucking warning on it"],
  ["Just just [__] stop", "Just just fucking stop"],
  ["I feel like [__] today", "I feel like shit today"],
  ["Don't do that [__] again", "Don't do that shit again"],
  ["weird [__] statue", "weird fucking statue"],
  ["[__] hell", "fucking hell"],
  ["[__] Hell", "fucking Hell"],
  ["Stop. [__] hell", "Stop. Fucking hell"],
  ["EAT [__] AND DIE", "EAT SHIT AND DIE"],
  ["WHAT THE [__]", "WHAT THE FUCK"],
  ["you are SO [__] up", "you are SO FUCKED up"],
  ["Jesus [__] Christ", "Jesus fucking Christ"],
  ["God [__] dammit", "God fucking dammit"],
  ["where the [__]", "where the fuck"],
  ["when the [__]", "when the fuck"],
  ["sweet [__] all", "sweet fuck all"],
  ["for the love of [__]", "for the love of fuck"],
  ["[__] knows", "fuck knows"],
  ["[__] hit the fan", "shit hit the fan"],
  ["no [__] given", "no fucks given"],
  ["give two [__]", "give two fucks"],
  ["a [__] storm", "a shit storm"],
  ["bad [__] happens", "bad shit happens"],
  ["tough [__] if you miss it", "tough shit if you miss it"],
  ["He said [__] this guy and left", "He said fuck this guy and left"],
  ["do this [__] thing", "do this shit thing"],
  ["do this [__]", "do this shit"],
  ["grow the [__] up", "grow the fuck up"],
  ["the actual [__]", "the actual fuck"],
  ["get your [__] together", "get your shit together"],
  ["blow the [__] out of it", "blow the shit out of it"],
  ["[__] this", "fuck this"],
  ["aw [__]", "aw fuck"],
  ["what in the [__] is going on", "what in the fuck is going on"],
  ["what is that [__]", "what is that shit"],
  ["this [__] is for kids", "this shit is for kids"],
  ["what the [\u00a0__\u00a0] are you doing?", "what the fuck are you doing?"],
  ["Are you [__] serious?", "Are you fucking serious?"],
  ["Why are you [__] jerking around?", "Why are you fucking jerking around?"],
  ["Bull [__] [__], dude.", "Bull fucking shit, dude."],
  ["you're [__] useless", "you're fucking useless"],
  ["that is [__] embarrassing", "that is fucking embarrassing"],
  ["wake the [__] up", "wake the fuck up"],
  ["of [__] control", "of fucking control"],
  ["can't [__] concentrate", "can't fucking concentrate"],
  ["just [__] concentrate", "just fucking concentrate"],
  ["your [__] ass", "your fucking ass"],
  ["my [__] eyes", "my fucking eyes"],
  ["get the [__] away", "get the fuck away"],
  ["get the [__] out", "get the fuck out"],
  ["get the [__] outta here", "get the fuck outta here"],
  ["get the [__] down", "get the fuck down"],
  ["get the [__] in there", "get the fuck in there"],
  ["sit the [__] down", "sit the fuck down"],
  ["calm the [__] down", "calm the fuck down"],
  ["the [__] you doing?", "the fuck you doing?"],
  ["the [__] was that?", "the fuck was that?"],
  ["are you [__] with me?", "are you fucking with me?"],
  ["I'm just [__] with you", "I'm just fucking with you"],
  ["you dream about [__] me", "you dream about fucking me"],
  ["don't [__] up my movie", "don't fuck up my movie"],
  ["what the [__] going on?", "what the fuck's going on?"],
  ["I wish a [__] would", "I wish a bitch would"],
  ["all the [__] time", "all the fucking time"],
  ["you [__] my wife", "you fucked my wife"],
  ["I [__] it up", "I fucked it up"],
  ["They have [__] it", "They have fucked it"],
  ["It has [__] me", "It has fucked me"],
  ["That had [__] it", "That had fucked it"],
  ["He is [__] it", "He is fucking it"],
  ["It keeps [__] me", "It keeps fucking me"],
  ["I'm good at [__] it", "I'm good at fucking it"],
  ["They will [__] me", "They will fuck me"],
  ["I need to [__] it", "I need to fuck it"],
  ["It almost [__] me", "It almost fucked me"],
  ["They make you [__] up", "They make you fuck up"],
  ["You are [__] up", "You are fucked up"],
  ["You're [__] up", "You're fucked up"],
  ["They kept [__] up", "They kept fucking up"],
  ["it's so [__] up", "it's so fucked up"],
  ["It's so [__] annoying.", "It's so fucking annoying."],
  ["I don't give a [__] about it.", "I don't give a fuck about it."],
  ["Bunny's drugs were [__] with", "Bunny's drugs were fucked with"],
  ["I don't [__] understand", "I don't fucking understand"],
  ["you [__] idiot", "you fucking idiot"],
  ["a [__] camera", "a fucking camera"],
  ["so [__] fast", "so fucking fast"],
  ["don't even [__] care", "don't even fucking care"],
  ["Don't you [__] attack me.", "Don't you fucking attack me."],
  ["I [__] need this.", "I fucking need this."],
  ["There is no [__] need for that.", "There is no fucking need for that."],
  ["This time. [__] need those kids.", "This time. Fucking need those kids."],
  ["Cancel the [__] meeting.", "Cancel the fucking meeting."],
  ["You should be [__] ashamed.", "You should be fucking ashamed."],
  ["Did you hear that [__]?", "Did you hear that shit?"],
  ["That magical [__] again.", "That magical bullshit again."],
  ["Oh [__] yeah it's your room.", "Oh shit yeah it's your room."],
  ["Let me [__] try.", "Let me fucking try."],
  ["Just let me [__] win.", "Just let me fucking win."],
  ["Like [__] that.", "Like fuck that."],
  ["[__] if I know.", "fuck if I know."],
  ["Let's go [__] it.", "Let's go fuck it."],
  ["How [__] dare you?", "How fucking dare you?"],
  ["every [__] [Music] time", "every fucking   time"],
  ["nobody gives a [__] about him", "nobody gives a fuck about him"],
  ["he [__] up", "he fucked up"],
  ["she [__] up", "she fucked up"],
  ["I [__] up", "I fucked up"],
  ["they [__] up", "they fucked up"],
  ["I'll be [__] pissed", "I'll be fucking pissed"],
  ["Are you [__] serious", "Are you fucking serious"],
  ["[__] idiots", "fucking idiots"],
  ["so [__] cool", "so fucking cool"],
  ["really [__] cool", "really fucking cool"],
  ["sons of [__]", "sons of bitches"],
  ["those son of [__]", "those son of bitches"],
  ["oh [__].", "oh fuck."],
  ["scares the [__] out of me", "scares the shit out of me"],
  ["kick the [__] out", "kick the shit out"],
  ["don't give me [__] about it", "don't give me shit about it"],
  ["show some [__] respect", "show some fucking respect"],
  ["better not [__] things up", "better not fuck things up"],
  ["I will [__] you up", "I will fuck you up"],
  ["It might [__] me up", "It might fuck me up"],
  ["It'll [__] them up", "It'll fuck them up"],
  ["I'm gonna [__] him up", "I'm gonna fuck him up"],
  ["You have to [__] us", "You have to fuck us"],
  ["You better not [__] around", "You better not fuck around"],
  ["We'll [__] around", "We'll fuck around"],
  ["They cannot [__] that", "They cannot fuck that"],
  ["They can't do [__] anything", "They can't do fucking anything"],
  ["I don't [__] around", "I don't fuck around"],
  ["They have [__] up", "They have fucked up"],
  ["Stop [__] up", "Stop fucking up"],
  ["Go [__] yourself", "Go fuck yourself"],
  ["Oh my [__] God", "Oh my fucking God"],
  ["God [__] damn it", "God fucking damn it"],
  ["I swear to [__] God", "I swear to fucking God"],
  ["The last [__] time", "The last fucking time"],
  ["Use your [__] phone", "Use your fucking phone"],
  ["They are [__] crazy", "They are fucking crazy"],
  ["They are so [__] bad.", "They are so fucking bad."],
  ["That's [__] awesome", "That's fucking awesome"],
  ["I'll [__] kill you", "I'll fucking kill you"],
  ["You couldn't [__] believe it", "You couldn't fucking believe it"],
  ["Are you [__] crazy?", "Are you fucking crazy?"],
  ["It smells like [__].", "It smells like shit."],
  ["That looks like [__].", "That looks like shit."],
  ["We're in deep [__].", "We're in deep shit."],
  ["I'll [__] you up", "I'll fuck you up"],
  ["I'll [__] do it", "I'll fucking do it"],
  ["Just [__] tell me", "Just fucking tell me"],
  ["I'll [__] show you", "I'll fucking show you"],
  ["I'm gonna [__] murder you", "I'm gonna fucking murder you"],
  ["She's gonna [__] murder him", "She's gonna fucking murder him"],
  ["Gonna [__] kill him", "Gonna fucking kill him"],
  ["The same [__] thing", "The same shit thing"],
  ["You [__] work", "You fucking work"],
  ["It [__] works", "It fucking works"],
  ["She doesn't have [__] time", "She doesn't have fucking time"],
  ["This was [__] absurd", "This was fucking absurd"],
  ["It is your [__] turn.", "It is your fucking turn."],
  ["The [__] wall", "The fucking wall"],
  ["It is [__] cool", "It is fucking cool"],
  ["Buckle the [__] up", "Buckle the fuck up"],
  ["Go the [__] to sleep", "Go the fuck to sleep"],
  ["You the [__] up", "You the fuck up"],
  ["We're being [__] with", "We're being fucked with"],
  ["I almost [__] that", "I almost fucked that"],
  ["Does it look [__] up?", "Does it look fucked up?"],
  ["We can get [__].", "We can get fucked."],
  ["We can get [__]", "We can get fucked"],
  ["pretty [__] great", "pretty fucking great"],
  ["Oh, my [__] God", "Oh, my fucking God"],
  ["like ah [__]", "like ah fuck"],
  ["and [__] like that", "and shit like that"],
  ["I'm sick of this [__].", "I'm sick of this shit."],
  ["Everything is going to [__].", "Everything is going to shit."],
  ["The plan went to [__].", "The plan went to shit."],
  ["The crowd needs to make some [__] noise.", "The crowd needs to make some fucking noise."],
  ["Somebody took a [__] in the hallway.", "Somebody took a shit in the hallway."],
  ["I took a huge [__] in that bathroom.", "I took a huge shit in that bathroom."],
  ["The dog has done a huge [__] in the yard.", "The dog has done a huge shit in the yard."],
  ["Yeah, no [__].", "Yeah, no shit."],
  ["They treated me like [__].", "They treated me like shit."],
  ["We don't have [__].", "We don't have shit."],
  ["They talk [__] right to your face.", "They talk shit right to your face."],
  ["We need to get [__] done.", "We need to get shit done."],
  ["Cut that [__] out.", "Cut that shit out."],
  ["We're all [__].", "We're all fucked."],
  ["Tone it the [__] down.", "Tone it the fuck down."],
  ["Let's get [__] up", "Let's get fucked up"],
  ["We are [__].", "We are fucked."],
  ["I have the smallest [__] mouse", "I have the smallest fucking mouse"],
  ["You see the fox [__] its head.", "You see the fox cocks its head."],
  ["She [__] an eyebrow.", "She cocks an eyebrow."],
  ["I'm a consumer [__].", "I'm a consumer whore."],
  ["I need to empty the [__].", "I need to empty the shitter."],
  ["I don't use the [__] as much.", "I don't use the shitter as much."],
  ["I waited 917 [__] years.", "I waited 917 fucking years."],
  ["It happened 1,000 [__] times.", "It happened 1,000 fucking times."],
  ["That took twenty five [__] minutes.", "That took twenty five fucking minutes."],
  ["Where's this [__]?", "Where's this motherfucker?"],
  ["We were [__] around.", "We were dicking around."],
  ["It kind of [__] me over.", "It kind of dicked me over."],
  ["I'm getting [__] over.", "I'm getting fucked over."],
  ["Those wretched [__].", "Those wretched cunts."],
  ["Dying is for [__].", "Dying is for pussies."],
  ["We need a [__] ton of cables.", "We need a shit ton of cables."],
  ["The fan base is [__] exhausting.", "The fan base is fucking exhausting."],
  ["That's the [__] right there.", "That's the shit right there."],
  ["They're kicking the [__] out of me.", "They're kicking the shit out of me."],
  ["She pushed the [__] out of him.", "She pushed the shit out of him."],
  ["I'm getting the [__] out of here.", "I'm getting the fuck out of here."],
  ["I have [__] no idea.", "I have fucking no idea."],
  ["Watch this [__].", "Watch this shit."],
  ["I deleted all that [__].", "I deleted all that shit."],
  ["Look at this [__]!", "Look at this shit!"],
  ["That was [__] awesome.", "That was fucking awesome."],
  ["You ain't got [__] left.", "You ain't got shit left."],
  ["Woo [__] yeah!", "Woo fuck yeah!"],
  ["[__] yeah dude.", "fuck yeah dude."],
  ["That frightened the [__] out of me.", "That frightened the shit out of me."],
  ["Seriously, [__] that guy.", "Seriously, fuck that guy."],
  ["Why am I doing [__] like this?", "Why am I doing shit like this?"],
  ["They can [__] right off.", "They can fuck right off."],
  ["There is [__] all over the floor.", "There is shit all over the floor."],
  ["I want to [__] with them.", "I want to fuck with them."],
  ["I [__] you not.", "I shit you not."],
  ["Someone tried to [__] on it.", "Someone tried to shit on it."],
  ["It freaks me the [__] out.", "It freaks me the fuck out."],
  ["Is that a [__] promise?", "Is that a fucking promise?"],
  ["You think you're [__] special?", "You think you're fucking special?"],
  ["What a mess, I'm [__] done.", "What a mess, I'm fucking done."],
  ["I [__] it in my pants.", "I shit it in my pants."],
  ["That is really [__] good.", "That is really fucking good."],
  ["It was a [__] good attempt.", "It was a fucking good attempt."],
  ["You want to [__] fight?", "You want to fucking fight?"],
  ["What are you [__] doing?", "What are you fucking doing?"],
  ["I don't want any of this [__].", "I don't want any of this shit."],
  ["There is a whole bunch of [__] here.", "There is a whole bunch of shit here."],
  ["There's so much [__] going on.", "There's so much shit going on."],
  ["Throw that [__] away.", "Throw that shit away."],
  ["They're up to shady [__] behind the scenes.", "They're up to shady shit behind the scenes."],
  ["They're [__] losers.", "They're fucking losers."],
  ["We're having a [__] blast.", "We're having a fucking blast."],
  ["That is [__] impossible.", "That is fucking impossible."],
  ["I would do dumb [__] like that.", "I would do dumb shit like that."],
  ["They don't do that [__] no more.", "They don't do that shit no more."],
  ["That's [__] up.", "That's fucked up."],
  ["Chloe's [__] up. That's final.", "Chloe's fucked up. That's final."],
  ["Liam’s [__] up, actually.", "Liam’s fucked up, actually."],
  ["What's the [__] point?", "What's the fucking point?"],
  ["I am going to [__] die.", "I am going to fucking die."],
  ["Just [__] go.", "Just fucking go."],
  ["Well [__] you.", "Well fuck you."],
  ["[__] you dude.", "fuck you dude."],
  ["Come the [__] on.", "Come the fuck on."],
  ["I can [__] do this.", "I can fucking do this."],
  ["I can [__] with this.", "I can fuck with this."],
  ["I don't have [__] time.", "I don't have fucking time."],
  ["I have a [__] Photon cannon.", "I have a fucking Photon cannon."],
  ["I hate that [__] dragon.", "I hate that fucking dragon."],
  ["That is [__] beautiful.", "That is fucking beautiful."],
  ["I have a [__] problem.", "I have a fucking problem."],
  ["Get the [__] away from me.", "Get the fuck away from me."],
  ["What the [__] was that?", "What the fuck was that?"],
  ["Get the [__] out of here.", "Get the fuck out of here."],
  ["We have been through some [__].", "We have been through some shit."],
  ["Can you figure this [__] out?", "Can you figure this shit out?"],
  ["This is a cluster [__].", "This is a cluster fuck."],
  ["That was [__] ridiculous.", "That was fucking ridiculous."],
  ["This is a little [__] up.", "This is a little fucked up."],
  ["I [__] did it.", "I fucking did it."],
  ["He was [__] furious.", "He was fucking furious."],
  ["We're out of the [__] woods.", "We're out of the fucking woods."],
  ["Back to the [__] game.", "Back to the fucking game."],
  ["Oh [__] balls.", "Oh fuck balls."],
  ["It was a complete [__] show.", "It was a complete shit show."],
  ["She doesn't [__] care.", "She doesn't fucking care."],
  ["We [__] it up.", "We fucked it up."],
  ["Please don't [__] me.", "Please don't fuck me."],
  ["Of course it [__].", "Of course it fucking."],
  ["We're all the way to [__].", "We're all the way to fucking."],
  ["Keep an eye on that [__].", "Keep an eye on that fucking."],
  ["I start [__] around.", "I start fucking around."],
  ["Absolute [__] chaos.", "Absolute fucking chaos."],
  ["He just [__].", "He just fucking."],
  ["This was a [__] surprise.", "This was a fucking surprise."],
  ["I've got [__] all over me.", "I've got shit all over me."],
  ["I have [__] to do.", "I have shit to do."],
  ["It's the [__] that I wanted.", "It's the shit that I wanted."],
  ["The dumbest [__] that I have ever done.", "The dumbest shit that I have ever done."],
  ["Uh well [__].", "Uh well shit."],
  ["She did a [__] one.", "She did a bullshit one."],

  ["Stay down [__].", "Stay down bitch."],
  ["What the absolute [__]?", "What the absolute fuck?"],
  ["He scared the [__] out of them.", "He scared the shit out of them."],
  ["The sparks just start [__] flying.", "The sparks just start fucking flying."],
  ["That was [__] epic.", "That was fucking epic."],
  ["I [__] lost.", "I fucking lost."],
  ["This [__] planet.", "This fucking planet."],
  ["It is my [__] turn.", "It is my fucking turn."],
  ["I'm full of [__].", "I'm full of shit."],
  ["Hurry the [__] up.", "Hurry the fuck up."],
  ["I feel like [__].", "I feel like shit."],
  ["Take a [__] and leave.", "Take a shit and leave."],
  ["You sick [__]!", "You sick fuck!"],
  ["[__] son of a bitch.", "fucking son of a bitch."],
  ["That is such [__].", "That is such bullshit."],
  ["Play dead, [__]!", "Play dead, bitch!"],
  ["[__] the police.", "fuck the police."],
  ["You posh [__].", "You posh twat."],
  ["Stop [__]-shaming.", "Stop slut-shaming."],
  ["None of you [__] know me.", "None of you motherfuckers know me."],
  ["Jake to the [__] rescue.", "Jake to the motherfucking rescue."],
  ["I won't apologize for this [__].", "I won't apologize for this shit."],
  ["Cut the [__].", "Cut the shit."],
  ["You crazy [__].", "You crazy bitch."],
  ["I do not give a [__].", "I do not give a fuck."],

  ["that's so [__] up", "that's so fucked up"],
  ["That's really [__] up.", "That's really fucked up."],
  ["Is that [__] up?", "Is that fucked up?"],
  ["He got his [__] rocked.", "He got his shit rocked."],
  ["It is a [__] up world.", "It is a fucked up world."],
  ["Here's the [__] up picture.", "Here's the fucked up picture."],
  ["They joined the [__] walk.", "They joined the slut walk."],
  ["It was a [__] move.", "It was a shit move."],
  ["I'm a [__] but I know it.", "I'm a bitch but I know it."],
  ["I'm like [__] which one?", "I'm like bitch which one?"],
  ["Which is [__] and they know it.", "Which is bullshit and they know it."],
  ["I might be [__], dude.", "I might be fucked, dude."],
  ["It might be [__] with our heads.", "It might be fucking with our heads."],
  ["Don't get me [__] started.", "Don't get me fucking started."],
  ["All this [__] started early.", "All this shit started early."],
  ["That [__] up my whole game.", "That fucked up my whole game."],
  ["Kissing and [__] but talking too.", "Kissing and shit but talking too."],
  ["Did that [__] reach out?", "Did that motherfucker reach out?"],
  ["What kind of [__] I got?", "What kind of bullshit. I got?"],
  ["You have got to be [__] me you clown.", "You have got to be shitting me you clown."],
  ["I'm not [__] on your game.", "I'm not shitting on your game."],
  ["Shut your [__] mouth.", "Shut your whore mouth."],
  ["The plants looked like [__].", "The plants looked like assholes."],
  ["Where'd that [__] go?", "Where'd that fucker go?"],
  ["That's my [__] boy.", "That's my fucking boy."],
  ["He does [__] push-ups.", "He does cock push-ups."],
  ["Was that the Mario [__] attack?", "Was that the Mario pussy attack?"],
  ["this is just [__] up", "this is just fucked up"],
  ["will [__] it up", "will fuck it up"],
  ["Will [__] things up.", "Will fuck things up."],
  ["this [__] is funny", "this shit is funny"],
  ["Say [__] it and move.", "Say fuck it and move."],
  ["The most insane [__] ever.", "The most insane shit ever."],
  ["Some really good [__].", "Some really good shit."],
  ["You're so full of [__].", "You're so full of shit."],
  ["You [__] up my plan.", "You fucked up my plan."],
  ["Yeah [__] me.", "Yeah fuck me."],
  ["What the [__] you want?", "What the fuck you want?"],
  ["explain what the [__] purpose is what is the", "explain what the fucking purpose is what is the"],
  ["For [__]'s sake.", "For fuck's sake."],
  ["What the [__]'s going on?", "What the fuck's going on?"],
  [">> No [__], that happened.", ">> No shit, that happened."],
  ["He ate [__] on the floor.", "He ate shit on the floor."],
  ["Do dumb [__].", "Do dumb shit."],
  ["Stop doing dumb [__].", "Stop doing dumb shit."],
  ["It's really [__] up.", "It's really fucked up."],
  ["Like really [__] up.", "Like really fucked up."],
  ["Yeah really [__] up.", "Yeah really fucked up."],
  ["I [__] hate it.", "I fucking hate it."],
  ["Just [__] stop it.", "Just fucking stop it."],
  ["Don't [__] touch it.", "Don't fucking touch it."],
  ["What the [__] is wrong with you?", "What the fuck is wrong with you?"],
  ["[__] you that's where it is.", "fuck you that's where it is."],
  ["Craig is an [__].", "Craig is an asshole."],
  ["Figure this [__] out.", "Figure this shit out."],
  ["Say some dumb [__].", "Say some dumb shit."],
  ["He said [__] it and left.", "He said fuck it and left."],
  ["I need to [__] it up.", "I need to fuck it up."],
  ["Oh [__] I did.", "Oh shit. I did."],
  ["Oh [__] I didn't.", "Oh shit. I didn't."],
  ["A [__] eating grin", "A shit eating grin"],
  ["You don't know jack [__].", "You don't know jack shit."],
  ["Just absolutely jack [__] nothing. It is", "Just absolutely jack shit nothing. It is"],
  ["I couldn't see [__] in the dark.", "I couldn't see shit in the dark."],
  ["I didn't see [__] at all.", "I didn't see shit at all."],
  ["I can't see [__] anymore.", "I can't see shit anymore."],
  ["I can't sing for [__].", "I can't sing for shit."],
  ["A [__] five year old.", "A fucking five year old."],
  ["This [__] is weird and bad.", "This shit is weird and bad."],
  ["A [__] effort.", "A fucking effort."],
];

const assertFilledExpectation = (expected) => {
  assert.ok(!/\[\s*__\s*\]/u.test(expected), "Rule tests must not expect an unfilled censor slot");
};
assert.throws(() => assertFilledExpectation("still [__] here"), /must not expect/u);

for (const [input, expected] of examples) {
  assertFilledExpectation(expected);
  assert.strictEqual(rules.applyDeterministicRules(input, { ambiguous: "first" }).text, expected);
}
const unfilledOutputPatterns = [
  /applyDeterministicRules\([\s\S]{0,500}?\)\.text\s*,\s*["'`][^"'`]*\[\s*__\s*\]/u,
  /textContent\s*,\s*["'`][^"'`]*\[\s*__\s*\]/u,
  /\.segs[\s\S]{0,200}?\.join\(["']{2}\)\s*,\s*["'`][^"'`]*\[\s*__\s*\]/u
];
for (const name of fs.readdirSync(__dirname).filter((file) => file.endsWith(".test.js"))) {
  const source = fs.readFileSync(path.join(__dirname, name), "utf8");
  assert.ok(!unfilledOutputPatterns.some((pattern) => pattern.test(source)),
    `${name} must not expect product output with an unfilled censor slot`);
}

assert.strictEqual(rules.applyDeterministicRules("Restart the whole [__] thing.").text, "Restart the whole fucking thing.");
for (const [input, expected] of [
  ["I want to [__] it", "I want to fuck it"],
  ["I want to [__] me", "I want to fuck me"]
]) assert.strictEqual(rules.applyDeterministicRules(input).text, expected);
assert.strictEqual(
  rules.applyDeterministicRules("Who gives a [__] about that?").text,
  "Who gives a shit about that?"
);
assert.strictEqual(
  rules.applyDeterministicRules("It is a weird [__] statue.").text,
  "It is a weird fucking statue."
);

assert.strictEqual(rules.applyDeterministicRules("holy [__]! that was close").text, "holy shit! that was close");
assert.strictEqual(rules.applyDeterministicRules("good [__]...").text, "good shit...");
assert.strictEqual(rules.applyDeterministicRules("holy [__]!?").text, "holy shit!?");
assert.strictEqual(rules.applyDeterministicRules("what the [__]?!").text, "what the fuck?!");
assert.strictEqual(rules.applyDeterministicRules("I got that [__]").text, "I got that shit");
assert.strictEqual(rules.applyDeterministicRules("holy [__] it's huge").text, "holy shit it's huge");
assert.strictEqual(rules.applyDeterministicRules("holy [__] it was huge").replacements.length, 0);
assert.strictEqual(rules.applyDeterministicRules("I'll [__] it up").text, "I'll fuck it up");
// The broad and generated word-class versions of `that [__] up` stay retired.
assert.strictEqual(rules.applyDeterministicRules("they dug that [__] up yeah").replacements.length, 0);
assert.strictEqual(rules.applyDeterministicRules("well that [__] up yeah").replacements.length, 0);
assert.ok(!rules.DETERMINISTIC_RULES.some((rule) => rule.template === "that [__] up"));
assert.strictEqual(rules.applyDeterministicRules("Oh, son of a [__]").text, "Oh, son of a bitch");
assert.strictEqual(rules.applyDeterministicRules("welcome to flavortown [__] car very nice").text,
  "welcome to flavortown fucking car very nice");
assert.strictEqual(rules.applyDeterministicRules("just [__] around").text, "just fucking around");
assert.strictEqual(rules.applyDeterministicRules("they're [__] up right now").text, "they're fucking up right now");
assert.strictEqual(rules.applyDeterministicRules("scare the [__] out of me").text, "scare the shit out of me");
assert.deepStrictEqual(
  rules.applyDeterministicRules("I don't give a [__] about it.").decisions[0].rule.candidates,
  ["fuck", "shit"]
);
assert.deepStrictEqual(
  rules.applyDeterministicRules("I don't give a [__] anymore.").decisions[0].rule.candidates,
  ["fuck", "shit"]
);
assert.deepStrictEqual(
  rules.applyDeterministicRules("Nobody gives a [__].").decisions[0].rule.candidates,
  ["fuck", "shit"]
);
assert.strictEqual(rules.applyDeterministicRules("watch this [__]").text, "watch this shit");
assert.strictEqual(rules.applyDeterministicRules("what the [__]", { ambiguous: "abstain" }).text, "what the fuck");
const defaultTraceResult = rules.applyDeterministicRules("Holy [__] it was huge");
assert.strictEqual(Object.prototype.hasOwnProperty.call(defaultTraceResult, "trace"), false);
const tracedAbstention = rules.applyDeterministicRules("Holy [__] it was huge", { trace: true });
assert.strictEqual(tracedAbstention.text, defaultTraceResult.text);
assert.strictEqual(tracedAbstention.trace.length, 1);
assert.strictEqual(tracedAbstention.trace[0].winner.status, "abstain");
assert.strictEqual(tracedAbstention.trace[0].winner.rule.template, "holy [__] *");
assert.strictEqual(tracedAbstention.trace[0].winner.tier, "exact");
assert.strictEqual(tracedAbstention.trace[0].winner.decision, null);
assert.ok(tracedAbstention.trace[0].alternatives.some((alternative) =>
  alternative.status === "blocked" && alternative.blockedBy.template === "holy [__] *"));
const tracedMultiSlot = rules.applyDeterministicRules("Bull [__] [__], dude.", { trace: true });
assert.strictEqual(tracedMultiSlot.text, "Bull fucking shit, dude.");
assert.strictEqual(tracedMultiSlot.trace[0].tokenSpan, 2);
assert.strictEqual(tracedMultiSlot.trace[0].winner.status, "winner");
assert.deepStrictEqual(tracedMultiSlot.trace[0].winner.candidates, ["fucking shit"]);
assert.strictEqual(tracedMultiSlot.trace[0].winner.decision.word, "fucking shit");
const tracedUnmatched = rules.applyDeterministicRules("qzxq [__] uvwz", { trace: true });
assert.strictEqual(tracedUnmatched.trace.length, 1);
assert.strictEqual(tracedUnmatched.trace[0].winner, null);
assert.deepStrictEqual(tracedUnmatched.trace[0].alternatives, []);

// Neither lowercased trie offsets nor raw label/blank lengths are display offsets.
const expandedCase = rules.applyDeterministicRules("İ".repeat(45) + " 🎶 [ __ ] qzx. what the [ __ ]?", { trace: true });
assert.deepStrictEqual(expandedCase.trace.map(({ tokenIndex, textStart, textEnd }) =>
  [tokenIndex, textStart, textEnd]), [[0, 49, 53], [1, 68, 73]]);
assert.strictEqual(expandedCase.replacements[0].word, "fuck?");
for (const prefix of ["İ", "İ".repeat(45), "qzx. İ 🎶 [ __ ] qzx. İ"]) {
  const withPrefix = rules.applyDeterministicRules(prefix + " [__] This.", { trace: true });
  const expected = rules.applyDeterministicRules(prefix.replace(/İ/g, "ø") + " [__] This.", { trace: true });
  assert.strictEqual(withPrefix.replacements.at(-1)?.word, "fuck.");
  assert.deepStrictEqual(withPrefix.replacements, expected.replacements);
  assert.deepStrictEqual(withPrefix.trace, expected.trace);
}
// Stripping a sound label must not invent a marker that the raw track never contained.
const embeddedLabel = rules.applyDeterministicRules("[\n[music]__] what the [__]", { trace: true });
assert.deepStrictEqual(embeddedLabel.trace.map(({ tokenIndex, textStart, textEnd }) =>
  [tokenIndex, textStart, textEnd]), [[0, 16, 20]]);
assert.strictEqual(embeddedLabel.replacements[0].tokenIndex, 0);
for (const prefix of ["[unclosed [__]", "[laughter [ __ ]]", "[music] [__]"]) {
  const result = rules.applyDeterministicRules("intro " + prefix + " and later what the [__] happens", { trace: true });
  assert.deepStrictEqual(result.replacements.map(x => [x.tokenIndex, x.word]), [[1, "fuck"]]);
}
for (const [prefix, word] of [["I’M", "FUCK"], ["I'm", "fuck"]]) {
  const input = prefix + " I [__]".repeat(40) + " x [__] it.";
  assert.strictEqual(rules.applyDeterministicRules(input).replacements.at(-1).word, word);
}

// Separated copies must preserve every decision and trace alternative, including
// blocked matches, abstentions, spanning decisions and unmatched kept blanks.
const transcript = "qzx. [music] Élan WHAT\u00a0THE [ __ ]? qzx. 3-D and [__] so. " +
  "qzx. Holy [__] Banana. qzx. Bull [__] [__], dude. qzx. a [__] [__] Scantron. " +
  "qzx. where the [__] Is it. qzx. foo [__] >> I. qzx. [__] this. qzx. ";
const displayLength = rules.normalizeCensoredTokens(transcript).replace("[music]", " ")
  .replace("[__] Scantron", "[__]. Scantron").replace("[__] >>", "[__]. >>").length;
for (const options of [{}, { ambiguous: "first", disabledRuleTemplates: ["holy [__] *"] }]) {
  const single = rules.applyDeterministicRules(transcript, { ...options, trace: true });
  const copies = 4;
  const repeatSlots = (slots) => Array.from({ length: copies }, (_, copy) => slots.map((slot) => ({
    ...slot, tokenIndex: slot.tokenIndex + copy * 10,
    textStart: slot.textStart + copy * displayLength, textEnd: slot.textEnd + copy * displayLength
  }))).flat();
  const expected = {
    text: single.text.repeat(copies),
    replacements: repeatSlots(single.replacements),
    decisions: repeatSlots(single.decisions)
  };
  const input = transcript.repeat(copies);
  assert.deepStrictEqual(rules.applyDeterministicRules(input, options), expected);
  assert.deepStrictEqual(rules.applyDeterministicRules(input, { ...options, trace: true }),
    { ...expected, trace: repeatSlots(single.trace) });
}

// Exercise the live open-ended prefix bound with a longer template in isolation.
const longPrefix = "across the valley beyond the ridge and through the quartz";
const extraGroup = compiler.group("exact/test", 1, compiler.patterns([longPrefix + " [fucking] …"]));
const context = vm.createContext({
  UncensoredRuleCompiler: compiler,
  UncensoredRuleData: { ...data, RULE_GROUPS: {
    ...data.RULE_GROUPS, exact: [extraGroup, ...data.RULE_GROUPS.exact]
  } }
});
vm.runInContext(fs.readFileSync(path.join(__dirname, "../src/rules.js"), "utf8"), context);
const isolated = context.UncensoredRules;
const spacedPrefix = longPrefix.replace(" ", "\t".repeat(80));
const ending = " >> what the [__]?";
assert.strictEqual(isolated.applyDeterministicRules("🪶" + spacedPrefix + " [__]" + ending).text,
  "🪶" + spacedPrefix + " fucking >> what the fuck?");
assert.strictEqual(isolated.applyDeterministicRules("𐐀" + spacedPrefix + " [__]" + ending).text,
  "𐐀" + spacedPrefix + " [__]. >> what the fuck?");

// Count sliced context and linear-search visits in the isolated realm. Eight
// times as many blanks should stay well below quadratic growth in either mode.
vm.runInContext(`
  const slice = String.prototype.slice;
  String.prototype.slice = function (start, end) {
    const result = slice.call(this, start, end);
    if (end !== undefined) sliced += result.length;
    return result;
  };
  for (const method of ["find", "some"]) {
    const search = Array.prototype[method];
    Array.prototype[method] = function (fn, self) {
      return search.call(this, (...args) => { visits++; return fn.apply(self, args); });
    };
  }
`, context);
for (const trace of [false, true]) {
  const work = (copies) => {
    context.sliced = context.visits = 0;
    isolated.applyDeterministicRules(transcript.repeat(copies), { trace });
    return [context.sliced, context.visits];
  };
  const small = work(4);
  work(32).forEach((value, i) => assert.ok(value <= small[i] * 12,
    `Superlinear ${i ? "search visits" : "slice volume"} (trace=${trace}): ${small[i]} -> ${value}`));
}
assert.deepStrictEqual(
  rules.applyDeterministicRules("watch this [__]").replacements.map((replacement) => ({
    source: replacement.source,
    score: replacement.score,
    margin: replacement.margin,
    support: replacement.support,
    tier: replacement.tier
  })),
  [{ source: "paired", score: 0.8649, margin: 0.7838, support: 37, tier: "productive" }]
);

assert.strictEqual(rules.formatWordCase("fucking", "that was WILD [__] today"), "FUCKING");
assert.strictEqual(rules.formatWordCase("fucking", "HAVING A [__] day"), "FUCKING");
assert.strictEqual(rules.formatWordCase("fucking", "having A [__] day"), "fucking");
assert.strictEqual(rules.formatWordCase("fucking", "I [__] hate this"), "fucking");
assert.strictEqual(rules.formatWordCase("fucking", "that was Wild [__] today"), "fucking");
assert.strictEqual(rules.applyDeterministicRules("this is clean").text, "this is clean");
assert.strictEqual(rules.applyDeterministicRules("he laughs oh [__]").replacements.length, 0);
assert.strictEqual(rules.applyDeterministicRules("Petty but I'm also a little [__]").replacements.length, 0);
assert.strictEqual(rules.applyDeterministicRules("I put a trash bag on my [__]").replacements.length, 0);
assert.strictEqual(rules.applyDeterministicRules("I didn't feel [__] now").replacements.length, 0);
assert.strictEqual(rules.applyDeterministicRules("speaking of [__] in the mouth").replacements.length, 0);
for (const ambiguous of [
  "You fucking [__].",
  "I want a [__].",
  "Give me a [__].",
  "That [__] was strange.",
  "There is [__] going on.",
  "I met him with a [__]."
]) assert.strictEqual(rules.applyDeterministicRules(ambiguous).replacements.length, 0);
assert.strictEqual(rules.applyDeterministicRules("Some [__] going on.").text, "Some shit going on.");
assert.strictEqual(rules.applyDeterministicRules("I love [__] like that.").text, "I love shit like that.");
assert.strictEqual(rules.applyDeterministicRules("are [__] wild").text, "are fucking wild");
assert.strictEqual(rules.applyDeterministicRules("is [__] hard").text, "is fucking hard");
assert.strictEqual(rules.applyDeterministicRules("You look like [__] idiot.").text, "You look like fucking idiot.");
assert.strictEqual(rules.applyDeterministicRules("Play dead, [__]! ♪").text, "Play dead, bitch! ♪");
assert.strictEqual(rules.applyDeterministicRules("a [__] excuse").replacements.length, 0);
assert.strictEqual(rules.applyDeterministicRules("it's [__] excuse me, how old are you").replacements.length, 0);
assert.strictEqual(rules.applyDeterministicRules("I don't [__] know").text, "I don't fucking know");
assert.strictEqual(rules.applyDeterministicRules("I would [__] know").text, "I would fucking know");
assert.strictEqual(rules.applyDeterministicRules("They are so [__].").text, "They are so fucked.");
assert.strictEqual(rules.applyDeterministicRules("are you [__]\nserious").text, "are you fucking\nserious");
assert.strictEqual(rules.applyDeterministicRules("Bull [__] [__], dude.").text, "Bull fucking shit, dude.");
assert.strictEqual(rules.applyDeterministicRules("some sick [__] Trying", { ambiguous: "first" }).text, "some sick fuck. Trying");
assert.strictEqual(rules.applyDeterministicRules("YOU SICK [__] WHERE are", { ambiguous: "first" }).text, "YOU SICK FUCK. WHERE are");
assert.strictEqual(
  rules.applyDeterministicRules("That worked. [__] yeah.").text,
  "That worked. Fuck yeah."
);
assert.strictEqual(
  rules.applyDeterministicRules("Holy [__]\nThere's so much.", { ambiguous: "first" }).text,
  "Holy shit.\nThere's so much."
);
assert.strictEqual(
  rules.applyDeterministicRules("Holy [__]\nAnd then we left.", { ambiguous: "first" }).text,
  "Holy shit.\nAnd then we left."
);
assert.strictEqual(
  rules.applyDeterministicRules("Holy [__]\nGod knows why.", { ambiguous: "first" }).text,
  "Holy shit\nGod knows why."
);
assert.strictEqual(
  rules.applyDeterministicRules("Holy [__]\nKevin arrived.", { ambiguous: "first" }).text,
  "Holy shit.\nKevin arrived."
);
assert.strictEqual(
  rules.applyDeterministicRules("Holy [__] >> There is so much.", { ambiguous: "first" }).text,
  "Holy shit. >> There is so much."
);
assert.strictEqual(
  rules.applyDeterministicRules("so [__] confused").text,
  "so fucking confused"
);
assert.strictEqual(rules.applyDeterministicRules("not giving a [__] about it").text,
  "not giving a shit about it"
);
assert.strictEqual(rules.applyDeterministicRules("This mechanic sucks [__].").text,
  "This mechanic sucks shit."
);
assert.strictEqual(rules.applyDeterministicRules("Sucks. [__].").text, "Sucks. Shit.");
assert.strictEqual(rules.applyDeterministicRules("You don't [__] cheat.").text,
  "You don't fucking cheat."
);
assert.strictEqual(rules.applyDeterministicRules("It was sad and [__] up.").text,
  "It was sad and fucked up."
);
const contractedParticiple = rules.applyDeterministicRules("Chloe's [__] up. That's final.");
assert.strictEqual(contractedParticiple.text, "Chloe's fucked up. That's final.");
assert.strictEqual(contractedParticiple.replacements[0].rule.template,
  "<contracted subject> [__] up<terminal punctuation>");
assert.strictEqual(rules.applyDeterministicRules("Obama's [__] up well").text,
  "Obama's [__] up well");
assert.strictEqual(rules.applyDeterministicRules("That [__] calms me down.").text,
  "That shit calms me down."
);
assert.strictEqual(rules.applyDeterministicRules("don't [__] where you eat").text,
  "don't shit where you eat"
);
assert.strictEqual(rules.applyDeterministicRules("a [__] answer").text,
  "a fucking answer"
);
assert.strictEqual(rules.applyDeterministicRules("every [__] law").text,
  "every fucking law"
);
// `holy [__] this` outranks the abstaining `holy [__] *`; `oh` and `you` failed the synthetic gate (68.8%, 77.1%).
assert.strictEqual(rules.applyDeterministicRules("Holy [__] this guy is").text, "Holy shit this guy is");
assert.strictEqual(rules.applyDeterministicRules("Holy [__] this guy is").replacements[0].rule.template, "holy [__] this");
for (const tail of ["these guys are", "oh my god", "you just heard"]) {
  const holyTail = rules.applyDeterministicRules(`Holy [__] ${tail}`);
  assert.strictEqual(holyTail.replacements.length, 0);
  assert.strictEqual(holyTail.decisions[0].rule.template, "holy [__] *");
}
// Phrase rules admitted on gate evidence (corpus/rules/evidence.jsonl, `union-admission-2026-10-08`). Each:
// positive (fills one word), priority (it wins its own input), ambiguity (one candidate), capitalisation,
// near-miss (a changed literal never fires it) and punctuation (dropping its comma/period/? never fires it).
const admittedUnion = [
  "all this [shit] and", "[fuck] all you", "a [fucking] like a", "[fucking] army", "[bitch] ass nigga",
  "a whole [fucking]", "[fucking] big ass", "can i [fuck] your", "[shit], chat.", "and [shit],",
  "don't know [shit] about", "didn't do [shit]", "[fucking] fraud.", "give a [fuck] if you",
  "give a [fuck]. i", "[fucking] hero", "do * [shit],", "[fucked] in the head", "[shit]. here",
  "[shit] like that,", "[shit] like this.", "mean, [shit],", "oh [shit]. he's", "[fucking] people.",
  "some hating [shit]", "same [shit].", "our [shit].", "spin that [shit]", "that [shit], bro.",
  "that [shit] wasn't", "that [shit] went", "the [fuck] you looking", "that [shit] at", "that [shit]. that",
  "this [shit]. it's", "this [shit]. like", "[fucking] ticket.", "[fucked] up the whole stream",
  "the [fuck]? the", "weird as [fuck],", "we've been [fucking]", "[shit], this", "with * [fucking] * and",
  "we * [shit] to", "this [shit],", "[fuck] y'all.", "you [fuck] off", "you * [fuck] off",
  "[shit]. yeah. yeah.", "[fucking] change", "like a [fucking] like", "good [shit].", "doing [shit].",
  "and [shit].", "holy [shit] it's", "holy [shit] * * * the", "holy [shit]. what", "there. holy [shit]",
  "and * * holy [shit]", "holy [shit] this"
];
for (const authored of admittedUnion) {
  const template = authored.replace(/\[[^\]]+\]/u, "[__]");
  const word = authored.match(/\[([^\]]+)\]/u)[1];
  const fill = (text) => text.replace(/\*/gu, "xx");
  const input = fill(template);
  const hit = rules.applyDeterministicRules(input);
  assert.strictEqual(hit.text, fill(authored.replace(/[\[\]]/gu, "")), `${authored} positive`);
  // Several narrow rules are redundant with a broader admitted one; the fill, not the winner, is the contract.
  assert.deepStrictEqual(rules.DETERMINISTIC_RULES.find((rule) => rule.template === template).candidates, [word]);
  assert.strictEqual(rules.applyDeterministicRules(input.replace(/^./u, (c) => c.toUpperCase())).replacements.length, 1);
  const miss = (text) => rules.applyDeterministicRules(text).replacements.every((r) => r.rule.template !== template);
  assert.ok(miss(input.replace(/[a-z']+/u, "qq")), `${authored} near-miss`);
  if (/[.,?]/u.test(template)) assert.ok(miss(input.replace(/[.,?]/gu, "")), `${authored} punctuation`);
}
// Kept-blank pairs: only the first blank is filled, the second stays open for Whisper.
for (const [input, expected] of [["you [__] [__]", "you fucking [__]"], ["you [__] [__].", "you fucking [__]."],
  ["you [__] word", "you [__] word"]]) {
  assert.strictEqual(rules.applyDeterministicRules(input).text, expected);
}
const holySpecific = rules.applyDeterministicRules("Holy [__] it was huge", { ambiguous: "first" });
assert.strictEqual(holySpecific.text, "Holy shit it was huge");
assert.strictEqual(holySpecific.decisions[0].rule.template, "holy [__] *");
for (const [input, expected] of [
  ["[__] it.", "fuck it."], ["[__] crazy", "fucking crazy"],
  ["just so [__]", "just so fucking"], ["like what the [__]", "like what the fuck"],
  ["shit holy [__]", "shit holy shit"], ["you son of a [__]", "you son of a bitch"]
]) assert.strictEqual(rules.applyDeterministicRules(input).text, expected);
for (const input of ["really give a [__]", "about that [__]"]) {
  const result = rules.applyDeterministicRules(input);
  assert.strictEqual(result.text, input);
  assert.ok(result.decisions[0].rule.candidates.length > 1);
}
for (const [input, expected] of [
  ["or some [__]", "or some shit"], ["dog [__]", "dog shit"],
  ["let's [__] go", "let's fucking go"],
  ["go [__] yourself", "go fuck yourself"], ["where the [__] is it", "where the fuck is it"],
  ["I [__] love this", "I fucking love this"], ["it [__] sucks", "it fucking sucks"],
  ["this [__] house", "this fucking house"], ["your [__] face", "your fucking face"],
  ["we could [__] believe", "we could fucking believe"],
  ["they should [__] tell", "they should fucking tell"],
  ["and [__] but honestly", "and shit but honestly"],
  ["piece of [__] shit", "piece of fucking shit"],
  ["to [__] all", "to shit all"],
  ["I [__] love it", "I fucking love it"],
  ["hurt my [__] neck", "hurt my fucking neck"],
  ["put your [__] hands down", "put your fucking hands down"],
  ["taking a [__]", "taking a shit"],
  ["no [__] off", "no fuck off"], ["so [__] much", "so fucking much"],
  ["don't [__] care", "don't fucking care"], ["talking [__] about it", "talking shit about it"],
  ["some crazy [__]", "some crazy shit"], ["up in this [__]", "up in this bitch"]
]) assert.strictEqual(rules.applyDeterministicRules(input).text, expected);
// Generated word-class rules and their vocabulary are excluded from the runtime.
assert.deepStrictEqual(data.WORD_CLASSES, {});
assert.ok(!rules.DETERMINISTIC_RULES.some((rule) => rule.groupId === "fallback/word-class"));
for (const input of ["we might [__] believe", "we could [__] eat", "we could [__] xqzzv", "we could [__] eat-xqzzv"]) {
  assert.strictEqual(rules.applyDeterministicRules(input).replacements.length, 0);
}
// Cache invalidation sees text the way runtime preprocesses it.
assert.strictEqual(rules.applyDeterministicRules("piece [Music] of [__]").text, "piece   of shit");
assert.ok(rules.templatesMatch(["piece of [__]"], "piece [Music] of [__]"));
// `*` takes a whole non-space chunk, so hyphenated words and decimals reach the regex.
for (const input of ["to build a [__]", "to build 3-D [__]", "to build 2.5 [__]"]) {
  assert.strictEqual(rules.applyDeterministicRules(input).text, input.replace("[__]", "fucking"));
}
for (const input of ["I [__] house", "this [__] spaceship"]) {
  const result = rules.applyDeterministicRules(input);
  assert.strictEqual(result.text, input);
  assert.ok(!result.replacements.some((replacement) =>
    ["<determiner> [__] <noun>", "<emphatic auxiliary> [__] <auxiliary action>"].includes(
      replacement.rule.template)));
}
assert.deepStrictEqual(rules.DETERMINISTIC_RULES.find((rule) => rule.template === "holy [__]").candidates, ["shit", "fuck", "fucking"]);
assert.deepStrictEqual(rules.DETERMINISTIC_RULES.find((rule) => rule.template === "was [__] around").candidates, ["fucking", "dicking", "fuck", "dickin", "fucked"]);
assert.deepStrictEqual(rules.DETERMINISTIC_RULES.find((rule) => rule.template === "getting [__] over").candidates, ["fucked", "dicked"]);
assert.deepStrictEqual(rules.DETERMINISTIC_RULES.find((rule) => rule.template === "a [__] ton").candidates, ["shit", "fucking", "fuck"]);
assert.deepStrictEqual(rules.DETERMINISTIC_RULES.find((rule) => rule.template === "some weird [__]").candidates,
  ["shit", "fucking", "bullshit", "fucked"]);
assert.deepStrictEqual(rules.DETERMINISTIC_RULES.find((rule) => rule.template === "kicking the [__] out").candidates, ["shit", "fuck"]);
assert.deepStrictEqual(rules.DETERMINISTIC_RULES.find((rule) => rule.template === "watch this [__]").candidates, ["shit", "fuck", "fucking"]);
assert.deepStrictEqual(rules.DETERMINISTIC_RULES.find((rule) => rule.template === "all that [__]").candidates, ["shit", "bullshit"]);
assert.deepStrictEqual(
  rules.DETERMINISTIC_RULES.filter((rule) => [
    "[__] is going ", "in a [__] ", "it's a [__]$",
    "have the [__] ", "it was [__]$", "than [__] ", "lot of [__] going",
    "was a [__]$", "there's so much [__]", "scared the [__] out",
    "<base-verb prefix> [__] <verb object>", "<copula> [__] <predicate>",
    "<determiner> [__] <noun>", "<emphatic auxiliary> [__] <auxiliary action>",
    "<emphatic subject> [__] <emphatic action>", "<mass-noun prefix> [__]",
    "the [__] is", "piece of [__] [__]",
    "[__] off", "[__] sucks", "[__] like this", "so [__] ", "just a [__] ",
    "[__] cool *", "* of [__] and", "and [__] i *",
    "to [__] * up", "like * [__] up"
  ].includes(rule.template)),
  []
);
assert.deepStrictEqual(rules.DETERMINISTIC_RULES.find((rule) => rule.template === "what the [__]").candidates, ["fuck"]);
assert.strictEqual(rules.DETERMINISTIC_RULES.some((rule) => rule.template === "[__] off"), false);
assert.deepStrictEqual(rules.DETERMINISTIC_RULES.find((rule) => rule.template === "[__] me").candidates, ["fuck", "fucked", "fucking", "shitting"]);
assert.deepStrictEqual(
  [
    "ass", "piss", "pissed", "crap", "bastard",
    "shitshow", "dogshit", "nigger",
    "fuckboy", "fuckton", "shitstain", "shitface", "shitbird"
  ]
    .filter((word) => rules.ALLOWED_WORDS.includes(word)),
  ["nigger"]
);
assert.ok(rules.DETERMINISTIC_RULES.every((rule) => rule.candidates.length));

// Literal templates keep their punctuation handling and priority.
[
  ["what the [__] they want", "fuck", "what the [__] they"],
  ["so [__] are we doing", "fuck", "[__] are we"],
  ["holy [__] that was", "shit", "holy [__] that"],
  ["the [__] is that", "fuck", "the [__] is that"],
  ["she's too [__] to care", "fucking", "she's too [__]"],
  ["he's [__] with me", "fucking", "he's [__] with"],
  ["talking [__] on him", "shit", "talking [__] on"],
  ["these are [__] good", "fucking", "these are [__]"],
  ["that on the [__] map", "fucking", "that on the [__]"],
  ["What the [__] you want?", "fuck", "what the [__] you"]
].forEach(([text, word, template]) => {
  const [replacement] = rules.applyDeterministicRules(text).replacements;
  assert.strictEqual(replacement.word, word, text);
  assert.strictEqual(replacement.rule.template, template, text);
});
["holy [__] banana", "[__] are banana", "the [__] is banana", "she's too [__]x"].forEach((text) => {
  assert.deepStrictEqual(rules.applyDeterministicRules(text).replacements.filter((replacement) =>
    replacement.rule.template !== "[__] banana"), [], text);
});

console.log("rules.test.js passed");
