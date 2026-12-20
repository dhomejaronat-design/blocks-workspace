import { expect, test, type Browser, type Page } from '@playwright/test';

const shots = process.env.SCREENSHOTS_DIR;
const shot = async (page: Page, name: string) => {
  if (shots) await page.screenshot({ path: `${shots}/${name}.png` });
};

async function signUp(browser: Browser, name: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const email = `${name.toLowerCase()}.${Date.now()}@example.com`;
  await page.goto('/');
  await page.getByLabel('Name').fill(name);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('correct horse battery');
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.locator('.page-title')).toHaveValue('Getting started');
  return { context, page, email };
}

const blockText = (page: Page, i: number) => page.locator('.block-input').nth(i);

test('two people write on the same page, one of them offline for a while', async ({ browser }) => {
  const ada = await signUp(browser, 'Ada');
  await expect(ada.page.locator('.block-todo')).toHaveCount(3);
  await shot(ada.page, '01-getting-started');

  // Ada makes a new page and uses markdown shortcuts.
  await ada.page.getByRole('button', { name: '+ New page' }).click();
  await expect(ada.page.locator('.page-title')).toHaveValue('');
  await ada.page.locator('.page-title').fill('Launch plan');
  await ada.page.locator('.page-title').press('Enter');
  await ada.page.locator('.click-to-add').click();
  const first = ada.page.locator('.block-input').first();
  await first.pressSequentially('# Goals');
  await expect(ada.page.locator('.block-heading1')).toHaveCount(1);
  await first.press('Enter');
  await ada.page.keyboard.type('[] Ship the beta to 50 testers');
  await ada.page.keyboard.press('Enter');
  await ada.page.keyboard.type('Write the release notes');
  await ada.page.keyboard.press('Enter');
  await ada.page.keyboard.press('Enter'); // an empty to-do turns back into text
  await ada.page.keyboard.type('Notes from the kickoff meeting');
  await expect(ada.page.locator('.block-todo')).toHaveCount(2);
  await expect(ada.page.locator('.status')).toHaveText('● Saved');
  const pageUrl = ada.page.url();

  // Bob signs up; Ada shares the page with him.
  const bob = await signUp(browser, 'Bob');
  await ada.page.getByRole('button', { name: 'Share' }).click();
  await ada.page.getByPlaceholder('Email of someone with an account').fill(bob.email);
  await ada.page.getByRole('button', { name: 'Invite' }).click();
  await expect(ada.page.locator('.person')).toHaveCount(1);
  await ada.page.keyboard.press('Escape');

  await bob.page.goto(pageUrl);
  await expect(bob.page.locator('.page-title')).toHaveValue('Launch plan');
  await expect(ada.page.locator('.presence .avatar')).toHaveCount(1); // Ada sees Bob is here

  // Both type into the same line at the same time.
  const line = 3;
  await blockText(ada.page, line).click();
  await ada.page.keyboard.press('End');
  await blockText(bob.page, line).click();
  await bob.page.keyboard.press('Home');
  const adaWords = ' on Monday';
  const bobWords = 'Team ';
  for (let i = 0; i < adaWords.length; i++) {
    await ada.page.keyboard.type(adaWords[i] as string);
    if (bobWords[i]) await bob.page.keyboard.type(bobWords[i] as string);
  }
  const expected = 'Team Notes from the kickoff meeting on Monday';
  await expect(blockText(ada.page, line)).toHaveValue(expected);
  await expect(blockText(bob.page, line)).toHaveValue(expected);
  await shot(ada.page, '02-live-collaboration');

  // Bob loses his connection and keeps writing.
  await bob.context.setOffline(true);
  await expect(bob.page.locator('.status')).toContainText('Offline');
  await blockText(bob.page, line).click();
  await bob.page.keyboard.press('End');
  await bob.page.keyboard.type(' (offline edit)');
  await expect(bob.page.locator('.status')).toContainText('unsynced');
  await shot(bob.page, '03-offline');

  // Meanwhile Ada edits the same line.
  await blockText(ada.page, line).click();
  await ada.page.keyboard.press('Home');
  await ada.page.keyboard.type('Draft: ');

  // Bob comes back: both edits are kept on both screens.
  await bob.context.setOffline(false);
  const merged = 'Draft: Team Notes from the kickoff meeting on Monday (offline edit)';
  await expect(blockText(bob.page, line)).toHaveValue(merged, { timeout: 20_000 });
  await expect(blockText(ada.page, line)).toHaveValue(merged);
  await expect(bob.page.locator('.status')).toHaveText('● Saved');

  // Search and AI answers find the page by its content.
  await ada.page.waitForTimeout(2500); // let the search index catch up
  await ada.page.keyboard.press('Control+k');
  await ada.page.getByPlaceholder('Search your pages by words or meaning…').fill('beta testers');
  await expect(ada.page.locator('.result').first()).toContainText('Launch plan');
  await shot(ada.page, '04-search');
  await ada.page.keyboard.press('Escape');

  await ada.page.getByRole('button', { name: '✨ Ask AI' }).click();
  await ada.page.getByPlaceholder('Ask a question…').fill('How many testers get the beta?');
  await ada.page.getByRole('button', { name: 'Ask', exact: true }).click();
  await expect(ada.page.locator('.qa .a')).toContainText('50 testers');
  await expect(ada.page.locator('.source').first()).toContainText('Launch plan');
  await shot(ada.page, '05-ask-ai');

  await ada.context.close();
  await bob.context.close();
});

test('a viewer can read but not type', async ({ browser }) => {
  const owner = await signUp(browser, 'Olivia');
  const viewer = await signUp(browser, 'Victor');
  await owner.page.getByRole('button', { name: 'Share' }).click();
  await owner.page.getByPlaceholder('Email of someone with an account').fill(viewer.email);
  await owner.page.locator('.share-form select').selectOption('viewer');
  await owner.page.getByRole('button', { name: 'Invite' }).click();
  await expect(owner.page.locator('.person')).toHaveCount(1);

  await viewer.page.goto(owner.page.url());
  await expect(viewer.page.locator('.badge')).toHaveText('View only');
  await expect(viewer.page.locator('.block-input').first()).toHaveAttribute('readonly', '');
  await owner.context.close();
  await viewer.context.close();
});
