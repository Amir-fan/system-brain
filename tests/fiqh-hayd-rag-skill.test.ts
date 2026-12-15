import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFiqhHaydRagSkill, FIQH_HAYD_RAG_SKILL_ID } from '../src/domain/naqaa/fiqh-hayd-rag-skill.ts';
import { APPROVED_SOURCE_TITLES } from '../src/domain/naqaa/fiqh-hayd-contracts.ts';
import type { SkillExecutionContext, SkillKnowledgePassage } from '../src/core/skill/skill.ts';

const APPROVED_SOURCE_ID = 'approved-source';
const passage = (sourceId = APPROVED_SOURCE_ID): SkillKnowledgePassage => ({
  chunkId: 'chunk-1', documentId: 'document-1', sourceId, sourceTitle: APPROVED_SOURCE_TITLES[0], chunkIndex: 0,
  text: 'أقل الطهر بين الحيضتين خمسة عشر يومًا.',
});

function context(opts: { response?: string; passages?: SkillKnowledgePassage[] } = {}) {
  const seen: { query?: string; queries: string[]; sourceIds?: string[]; topK?: number; message?: string; instructions?: string; maxOutputTokens?: number } = { queries: [] };
  return {
    seen,
    value: {
      projectId: 'project', actor: 'actor',
      input: {
        text: 'ما معنى الطهر بين الحيضتين؟',
        recentTurns: [{ role: 'user', text: 'عندي سؤال عن الطهر.' }],
      },
      knowledge: {
        async resolveSources() { return [{ id: APPROVED_SOURCE_ID, title: APPROVED_SOURCE_TITLES[0] }]; },
        async search(input: { query: string; sourceIds?: string[]; topK?: number }) {
          seen.query = input.query;
          seen.queries.push(input.query);
          seen.sourceIds = input.sourceIds;
          seen.topK = input.topK;
          return opts.passages ?? [passage()];
        },
        async adjacent() { return []; },
      },
      model: {
        async generateText(input: { instructions?: string; message?: string; maxOutputTokens?: number }) {
          seen.instructions = input.instructions;
          seen.message = input.message;
          seen.maxOutputTokens = input.maxOutputTokens;
          return { text: opts.response ?? 'هو فترة انقطاع الدم بين حيضة وأخرى.' };
        },
      },
    } as unknown as SkillExecutionContext,
  };
}

test('conversational RAG sends only approved-source evidence to one natural-language model call', async () => {
  const { value, seen } = context();
  const result = await createFiqhHaydRagSkill().execute(value) as Record<string, any>;

  assert.equal(createFiqhHaydRagSkill().id, FIQH_HAYD_RAG_SKILL_ID);
  assert.deepEqual(seen.sourceIds, [APPROVED_SOURCE_ID]);
  assert.equal(seen.topK, 2);
  assert.match(seen.query ?? '', /ما معنى الطهر/);
  assert.match(seen.message ?? '', /عندي سؤال عن الطهر/);
  assert.match(seen.message ?? '', /أقل الطهر/);
  assert.match(seen.instructions ?? '', /فقط الحقائق الموجودة/);
  assert.match(seen.instructions ?? '', /المذهب الشافعي/);
  assert.match(seen.instructions ?? '', /سؤالًا واحدًا فقط/);
  assert.match(seen.instructions ?? '', /لا تسألي عن معلومة صرّحت بها المستخدمة سابقًا/);
  assert.match(seen.instructions ?? '', /لا تستبدلي «أكثر الحيض»/);
  assert.match(seen.instructions ?? '', /لا تعيدي التحية أو التعريف بنفسك/);
  assert.match(seen.instructions ?? '', /كم يومًا استمر الانقطاع قبل عودة الدم/);
  assert.match(seen.message ?? '', /هذه متابعة داخل محادثة قائمة/);
  assert.equal(seen.maxOutputTokens, 1_536);
  assert.equal(result.answer.text, 'هو فترة انقطاع الدم بين حيضة وأخرى.');
  assert.deepEqual(result.answer.evidenceIds, ['chunk-1']);
  assert.equal(result.trace.sourceSupport, 'SUPPORTED');
});

test('conversational RAG resolves every client-approved fiqh source before retrieval', async () => {
  const { value } = context();
  let requestedTitles: string[] = [];
  value.knowledge!.resolveSources = async (titles) => {
    requestedTitles = titles;
    return [{ id: APPROVED_SOURCE_ID, title: APPROVED_SOURCE_TITLES[0] }];
  };

  const result = await createFiqhHaydRagSkill().execute(value) as Record<string, any>;

  assert.deepEqual(requestedTitles, [...APPROVED_SOURCE_TITLES]);
});

test('conversational RAG excludes a retrieval hit outside the approved source set', async () => {
  const { value } = context({ passages: [passage('unapproved-source')] });
  const result = await createFiqhHaydRagSkill().execute(value) as Record<string, any>;

  assert.equal(result.trace.status, 'SOURCE_GAP');
  assert.equal(result.answer.evidenceIds, undefined);
});

test('conversational RAG expands natural wording for blood returning after dryness into approved-source terms across follow-up turns', async () => {
  const { value, seen } = context();
  value.input = {
    text: '3',
    recentTurns: [
      { role: 'user', text: 'رأيت جفافًا تامًا ثم عاد الدم بعد يومين، ما الحكم؟' },
      { role: 'assistant', text: 'كم مدة نزول الدم قبل أن ينقطع؟' },
    ],
  };

  await createFiqhHaydRagSkill().execute(value);

  assert.match(seen.query ?? '', /انقطاع الدم وعودته النقاء الحيض المتقطع/);
});

test('returning-blood answer excludes a conflicting other-school excerpt when the approved Shafi’i passage is present', async () => {
  const otherSchool = { ...passage(), chunkId: 'other-school', text: 'إذا كان النقاء أقل من يوم فلا يكون طهرًا.' };
  const shafii = {
    ...passage(), chunkId: 'shafii',
    text: 'النقاء المتخلل لدم الحيض إذا لم يجاوز مع الدم أكثر الحيض فهو حيض، بشرط ألا يقل مجموع الدماء عن أقل الحيض، وهو ما ذهب إليه الشافعية في الأظهر.',
  };
  const { value, seen } = context({ passages: [otherSchool, shafii] });
  value.input = { text: 'رأيت جفافًا تامًا ثم عاد الدم بعد يومين، ما الحكم؟' };

  const result = await createFiqhHaydRagSkill().execute(value) as Record<string, any>;

  assert.match(seen.message ?? '', /الشافعية في الأظهر/);
  assert.doesNotMatch(seen.message ?? '', /إذا كان النقاء أقل من يوم/);
  assert.deepEqual(result.answer.evidenceIds, ['shafii']);
});

test('a greeting after a pending case question does not re-run the old ruling', async () => {
  const { value, seen } = context({ response: 'أهلًا بكِ، أنا هنا معكِ. خذي راحتكِ واسأليني ما تريدين.' });
  value.input = {
    text: 'مرحبا',
    recentTurns: [
      { role: 'user', text: 'رأيت جفافًا تامًا ثم عاد الدم بعد يومين، ما الحكم؟' },
      { role: 'assistant', text: 'كم يومًا استمر الانقطاع قبل عودة الدم؟' },
    ],
  };

  const result = await createFiqhHaydRagSkill().execute(value) as Record<string, any>;

  assert.equal(result.answer.text, 'أهلًا بكِ، أنا هنا معكِ. خذي راحتكِ واسأليني ما تريدين.');
  assert.deepEqual(seen.queries, [], 'a greeting must not retrieve old case evidence');
  assert.match(seen.message ?? '', /رأيت جفافًا تامًا/, 'the social reply retains the conversation context');
  assert.match(seen.instructions ?? '', /اجتماعية قصيرة/, 'the model receives the social-turn boundary');
  assert.equal(seen.maxOutputTokens, 512);
});

test('conversational RAG anchors a direct Shafi’i postpartum-limit question to the exact approved rule', async () => {
  const { value, seen } = context({ passages: [{
    ...passage(),
    text: `${'مقدمة مرجعية '.repeat(85)}أن لا يزيد الدم على 60 يوماً.`,
  }] });
  value.input = { text: 'ما هو الحد الأقصى لأيام النفاس؟' };

  const result = await createFiqhHaydRagSkill().execute(value) as Record<string, any>;

  assert.ok(
    seen.queries.some(query => /أن لا يزيد الدم على 60 يوماً/.test(query)),
    'the source search must include the exact Shafi’i postpartum-limit anchor',
  );
  assert.match(result.answer.text, /60 يومًا/);
  assert.doesNotMatch(result.answer.text, /ما زاد.*استحاضة/);
});

test('postpartum bleeding beyond the maximum includes the approved classification nuance', async () => {
  const limit = { ...passage(), chunkId: 'limit', text: 'أكثر النفاس 60 يوماً، وما زاد فهو استحاضة.' };
  const nuanced = {
    ...passage(), chunkId: 'nuanced', sourceTitle: APPROVED_SOURCE_TITLES[1],
    text: 'على قول الشافعي في أصح القولين، ما رأته من دم بعد هذه الأيام فهو دم حيض إن أمكن وإلا فهو دم إستحاضة.',
  };
  const { value, seen } = context({ passages: [limit, nuanced] });
  value.input = {
    text: 'إذا استمر الدم 65 يومًا؟',
    recentTurns: [{ role: 'user', text: 'ما هو الحد الأقصى لأيام النفاس؟' }],
  };

  const result = await createFiqhHaydRagSkill().execute(value) as Record<string, any>;

  assert.ok(seen.queries.some(query => /دم حيض إن أمكن/u.test(query)));
  assert.match(result.answer.text, /قد يكون حيضًا إن أمكن/);
  assert.match(result.answer.text, /لا يصح الجزم/);
  assert.equal(seen.message, undefined, 'an ambiguous personal ruling must not reach the generative model');
  assert.deepEqual(result.answer.evidenceIds, ['nuanced', 'limit']);
});
