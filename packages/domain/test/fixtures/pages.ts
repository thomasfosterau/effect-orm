import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  Aggregate,
  Archive,
  Audit,
  Decision,
  FieldRole,
  Locale,
  Ontology,
  OpenStatement,
  Tenancy,
  Type,
} from "@thomasfosterau/effect-domain";

export const Page = Type.make("Page", {
  fields: {
    title: FieldRole.translatable(Schema.String),
    standfirst: Schema.optionalKey(FieldRole.translatable(Schema.String)),
    summary: FieldRole.translatable(Schema.OptionFromNullOr(Schema.String)),
    slug: FieldRole.writeOnce(Schema.String),
    publishAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
    tags: Schema.Array(Schema.String),
    ...Tenancy.fields,
    ...Audit.fields,
    ...Archive.fields,
  },
});
export const Article = Type.make("Article", {
  supertypes: [Page],
  fields: { words: Schema.Int, kicker: FieldRole.writeOnce(Schema.optionalKey(Schema.String)) },
});
export const Review = Type.make("Review", {
  supertypes: [Article],
  fields: { stars: Schema.Int },
});

export class Write extends Schema.TaggedClass<Write, { readonly brand: unique symbol }>()("Write", {
  title: Schema.String,
  slug: Schema.String,
  standfirst: Schema.optionalKey(Schema.String),
}) {}
export class Retitle extends Schema.TaggedClass<Retitle, { readonly brand: unique symbol }>()(
  "Retitle",
  { title: Schema.String },
) {}
export class Expand extends Schema.TaggedClass<Expand, { readonly brand: unique symbol }>()(
  "Expand",
  { words: Schema.Int, kicker: Schema.String },
) {}
export class Count extends Schema.TaggedClass<Count, { readonly brand: unique symbol }>()("Count", {
  words: Schema.Int,
}) {}
export class State extends Schema.TaggedClass<State, { readonly brand: unique symbol }>()("State", {
  statements: OpenStatement.Statements,
}) {}
export class Translate extends Schema.TaggedClass<Translate, { readonly brand: unique symbol }>()(
  "Translate",
  {
    locale: Locale.Tag,
    title: Schema.String,
    summary: Schema.optionalKey(Schema.Option(Schema.String)),
    from: Schema.optionalKey(Locale.Tag),
  },
) {}
export class TooShort extends Schema.TaggedError<TooShort, { readonly brand: unique symbol }>()(
  "TooShort",
  {},
) {}

export const Pages = Aggregate.forRoot(Page, {
  partition: Aggregate.partition(Ontology.make([Page, Article, Review]), { roots: [Page] }),
  id: Schema.String,
  events: [Archive.Archived, Archive.Restored],
})
  .creates(Write, (input) =>
    Effect.map(
      FieldRole.create(
        Page,
        {
          title: input.title,
          slug: input.slug,
          tags: ["new"],
          summary: Option.some("In short"),
          ...(input.standfirst !== undefined && { standfirst: input.standfirst }),
        },
        {},
      ),
      (page) => Decision.accept(page),
    ),
  )
  .handles(Retitle, (page, { title }) =>
    Effect.succeed(Decision.accept(Type.patch(page, { title }))),
  )
  .handles(Expand, (page, { words, kicker }) =>
    Effect.map(Type.refine(page, Article, { words, kicker }), (article) =>
      Decision.accept(article),
    ),
  )
  .handles(State, (page, { statements }) =>
    Effect.succeed(Decision.accept({ ...page, statements })),
  )
  .handles(Translate, (page, { locale, title, summary, from }) =>
    Effect.map(
      Locale.patch(
        Page,
        page,
        locale,
        { title, ...(summary !== undefined && { summary }) },
        from === undefined ? undefined : { from, method: "human" },
      ),
      (translated) => Decision.accept(translated),
    ),
  )
  .handles(Archive.Archive, Archive.archive)
  .handles(Archive.Restore, Archive.restore)
  .on(Article)
  .handles(Count, (article, { words }) =>
    Effect.succeed(Decision.accept(Type.patch(article, { words }))),
  )
  .onConstraint("words_positive", () => new TooShort());
