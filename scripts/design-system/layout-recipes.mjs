import { readFileSync } from "node:fs";
import { join } from "node:path";

import ts from "typescript";

export const LAYOUT_RECIPE_FIXTURE_FILE =
  "apps/desktop/src/renderer/__fixtures__/layout-recipes.tsx";
export const LAYOUT_RECIPES_TEMPLATE_FILE =
  "agents/skills/zeros-ui-layout-recipes.template.md";
export const LAYOUT_RECIPES_FILE = "agents/skills/zeros-ui-layout-recipes.md";

const RECIPE_COLLECTION = "layoutRecipeSnippets";
const RECIPE_PLACEHOLDER = /\{\{recipe:([A-Za-z][A-Za-z0-9]*)\}\}/g;

function recipeKey(name) {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text;
  throw new Error("Layout recipe keys must be identifiers or string literals.");
}

function unwrapParentheses(expression) {
  let current = expression;
  while (ts.isParenthesizedExpression(current)) current = current.expression;
  return current;
}

function dedentSnippet(source) {
  const lines = source.split("\n");
  const indentation = lines
    .slice(1)
    .filter((line) => line.trim())
    .map((line) => line.match(/^[\t ]*/)[0].length);
  const commonIndent = indentation.length ? Math.min(...indentation) : 0;
  return lines
    .map((line, index) => {
      if (index === 0 || !line.trim()) return line;
      return line.slice(
        Math.min(commonIndent, line.match(/^[\t ]*/)[0].length),
      );
    })
    .join("\n");
}

export function extractLayoutRecipeSnippets(fixtureSource) {
  const sourceFile = ts.createSourceFile(
    LAYOUT_RECIPE_FIXTURE_FILE,
    fixtureSource,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  if (sourceFile.parseDiagnostics.length) {
    const message = ts.flattenDiagnosticMessageText(
      sourceFile.parseDiagnostics[0].messageText,
      "\n",
    );
    throw new Error(`Layout recipe fixture has invalid TSX: ${message}`);
  }

  const declaration = sourceFile.statements
    .filter(ts.isVariableStatement)
    .flatMap((statement) => statement.declarationList.declarations)
    .find(
      (candidate) =>
        ts.isIdentifier(candidate.name) &&
        candidate.name.text === RECIPE_COLLECTION,
    );
  if (
    !declaration ||
    !declaration.initializer ||
    !ts.isObjectLiteralExpression(declaration.initializer)
  ) {
    throw new Error(
      `Layout recipe fixture must define ${RECIPE_COLLECTION} as an object.`,
    );
  }

  const snippets = new Map();
  for (const property of declaration.initializer.properties) {
    if (!ts.isPropertyAssignment(property)) {
      throw new Error(
        "Layout recipe fixture entries must be named JSX values.",
      );
    }
    const key = recipeKey(property.name);
    if (snippets.has(key))
      throw new Error(`Duplicate layout recipe key: ${key}`);

    const expression = unwrapParentheses(property.initializer);
    if (
      !ts.isJsxElement(expression) &&
      !ts.isJsxFragment(expression) &&
      !ts.isJsxSelfClosingElement(expression)
    ) {
      throw new Error(`Layout recipe "${key}" must be a JSX value.`);
    }

    snippets.set(
      key,
      dedentSnippet(
        fixtureSource.slice(expression.getStart(sourceFile), expression.end),
      ).trimEnd(),
    );
  }
  return snippets;
}

export function renderLayoutRecipeDocument(template, fixtureSource) {
  const snippets = extractLayoutRecipeSnippets(fixtureSource);
  const placeholders = [...template.matchAll(RECIPE_PLACEHOLDER)].map(
    (match) => match[1],
  );
  const duplicate = placeholders.find(
    (key, index) => placeholders.indexOf(key) !== index,
  );
  if (duplicate)
    throw new Error(
      `Duplicate layout recipe template placeholder: ${duplicate}`,
    );

  for (const key of placeholders) {
    if (!snippets.has(key))
      throw new Error(
        `Layout recipe template references missing fixture key: ${key}`,
      );
  }
  for (const key of snippets.keys()) {
    if (!placeholders.includes(key))
      throw new Error(`Layout recipe "${key}" is missing from the template.`);
  }

  return template.replace(RECIPE_PLACEHOLDER, (_, key) =>
    ["```tsx", snippets.get(key), "```"].join("\n"),
  );
}

export function layoutRecipeDocumentIsCurrent(
  template,
  fixtureSource,
  document,
) {
  return renderLayoutRecipeDocument(template, fixtureSource) === document;
}

export function generatedLayoutRecipeDocument(root) {
  const template = readFileSync(
    join(root, LAYOUT_RECIPES_TEMPLATE_FILE),
    "utf8",
  );
  const fixture = readFileSync(join(root, LAYOUT_RECIPE_FIXTURE_FILE), "utf8");
  return renderLayoutRecipeDocument(template, fixture);
}
