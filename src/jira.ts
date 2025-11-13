import axios from 'axios';
import { JiraUser, issueIdSchema, idOrKeySchema } from './types.js';
import config from './config.js';

// Determine appropriate Authorization header based on configured auth type
const authType = config.jiraApi.authType || 'basic';
const authHeader =
  authType === 'bearer'
    ? `Bearer ${config.jiraApi.token}`
    : `Basic ${Buffer.from(`${config.jiraApi.email || ''}:${config.jiraApi.token}`).toString('base64')}`;

// Cache for cloudId to avoid repeated requests
let cloudIdCache: string | null = null;

// Standardized error handling for Jira API
function formatJiraError(error: unknown, context: string): Error {
  if (axios.isAxiosError(error)) {
    const statusCode = error.response?.status;
    const url = error.config?.url || 'unknown URL';
    const method = error.config?.method?.toUpperCase() || 'unknown method';
    const message =
      error.response?.data?.message ||
      (Array.isArray(error.response?.data?.errorMessages)
        ? error.response.data.errorMessages.join(', ')
        : undefined) ||
      error.response?.data?.error ||
      error.message ||
      'No message available';
    return new Error(
      `${context}: ${statusCode} - ${message} (${method} ${url})`,
    );
  }
  if (error instanceof Error) {
    return new Error(`${context}: ${error.message}`);
  }
  return new Error(`${context}: ${String(error)}`);
}

/**
 * Get cloudId for the Jira instance (required for OAuth bearer token with scoped APIs)
 * According to Atlassian docs: https://developer.atlassian.com/cloud/jira/software/rest/intro/#base-url-differences
 *
 * Priority order:
 * 1. Use configured cloudId from JIRA_CLOUD_ID environment variable (if set)
 * 2. Use cached cloudId from previous API call (if available)
 * 3. Fallback: Fetch cloudId from /_edge/tenant_info API endpoint
 */
async function getCloudId(): Promise<string> {
  // Priority 1: Use configured cloudId from environment variable if available
  if (config.jiraApi.cloudId) {
    return config.jiraApi.cloudId;
  }

  // Priority 2: Use cached cloudId from previous API call if available
  if (cloudIdCache) {
    return cloudIdCache;
  }

  // Priority 3: Fallback - Fetch cloudId from /_edge/tenant_info API
  try {
    const response = await axios.get<{ cloudId: string }>(
      `${config.jiraApi.baseUrl}/_edge/tenant_info`,
      {
        headers: {
          Authorization: authHeader,
          Accept: 'application/json',
        },
      },
    );

    if (!response.data?.cloudId) {
      throw new Error('CloudId not found in tenant_info response');
    }

    const cloudId = response.data.cloudId;
    if (!cloudId) {
      throw new Error('CloudId is empty in tenant_info response');
    }

    // Cache the fetched cloudId for future use
    cloudIdCache = cloudId;
    return cloudId;
  } catch (error) {
    throw formatJiraError(error, 'Failed to get cloudId');
  }
}

/**
 * Get the appropriate base URL for Jira API calls
 * For bearer tokens with scopes, use: https://api.atlassian.com/ex/jira/{cloudId}
 * For basic auth, use the standard Jira instance URL
 */
async function getJiraApiBaseUrl(): Promise<string> {
  if (authType === 'bearer') {
    const cloudId = await getCloudId();
    return `https://api.atlassian.com/ex/jira/${cloudId}`;
  }
  return config.jiraApi.baseUrl;
}

// Jira API client with authentication
// Note: baseURL will be set dynamically for bearer tokens
const jiraApi = axios.create({
  baseURL: config.jiraApi.baseUrl,
  headers: {
    Authorization: authHeader,
    Accept: 'application/json',
    'Content-Type': 'application/json',
  },
});

/**
 * Get user's account ID using the configured email or /myself endpoint
 * For service accounts, use email search directly (service accounts don't support /myself)
 */
export async function getCurrentUserAccountId(): Promise<string> {
  try {
    const baseUrl = await getJiraApiBaseUrl();

    // Debug: log the email being used
    console.error(
      `[DEBUG] Using email: ${config.jiraApi.email}, baseUrl: ${baseUrl}`,
    );

    // Check if this is a service account (service accounts have @serviceaccount.atlassian.com domain)
    const isServiceAccount = config.jiraApi.email?.includes(
      '@serviceaccount.atlassian.com',
    );

    // For bearer tokens with regular users, try /myself endpoint first (doesn't require email)
    // Service accounts don't support /myself endpoint, so skip it for them
    if (authType === 'bearer' && !isServiceAccount) {
      try {
        const myselfPath = '/rest/api/3/myself';
        const myselfUrl = `${baseUrl}${myselfPath}`;
        const myselfResponse = await axios.get<JiraUser>(myselfUrl, {
          headers: {
            Authorization: authHeader,
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
        });

        if (myselfResponse.data?.accountId) {
          return myselfResponse.data.accountId;
        }
      } catch (myselfError) {
        // Fallback to email search if /myself fails
        const myselfErrorMsg = axios.isAxiosError(myselfError)
          ? `${myselfError.response?.status} - ${myselfError.response?.data?.message || myselfError.message}`
          : String(myselfError);
        console.warn(
          `Failed to get user from /myself endpoint (${myselfErrorMsg}), falling back to email search`,
        );
      }
    }

    // Use email search (required for basic auth, service accounts, or if /myself fails)
    if (!config.jiraApi.email) {
      throw new Error(
        'JIRA_EMAIL is required to resolve the current user when using Jira APIs that rely on an email lookup',
      );
    }

    const apiPath = '/rest/api/3/user/search';
    const fullUrl = `${baseUrl}${apiPath}`;

    const response = await axios.get<JiraUser[]>(fullUrl, {
      headers: {
        Authorization: authHeader,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      params: { query: config.jiraApi.email },
    });

    const users = response.data;
    if (!users || users.length === 0) {
      throw new Error(
        `No user found with email: ${config.jiraApi.email}. API returned empty results.`,
      );
    }

    // Find exact email match (case-insensitive)
    const user = users.find(
      (u: JiraUser) =>
        u.emailAddress?.toLowerCase() === config.jiraApi.email?.toLowerCase(),
    );

    if (!user) {
      const foundEmails = users
        .map((u: JiraUser) => u.emailAddress || 'no email')
        .join(', ');
      throw new Error(
        `No exact match for email: ${config.jiraApi.email}. Found users: ${foundEmails}`,
      );
    }

    return user.accountId;
  } catch (error) {
    throw formatJiraError(error, 'Failed to get user account ID');
  }
}

/**
 * Get user account ID by email address
 * This allows getting account ID for any user, not just the configured one
 */
export async function getUserAccountIdByEmail(email: string): Promise<string> {
  try {
    const baseUrl = await getJiraApiBaseUrl();
    const apiPath = '/rest/api/3/user/search';
    const fullUrl = `${baseUrl}${apiPath}`;

    const response = await axios.get<JiraUser[]>(fullUrl, {
      headers: {
        Authorization: authHeader,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      params: { query: email },
    });

    const users = response.data;
    if (!users || users.length === 0) {
      throw new Error(
        `No user found with email: ${email}. API returned empty results.`,
      );
    }

    // Find exact email match (case-insensitive)
    const user = users.find(
      (u: JiraUser) => u.emailAddress?.toLowerCase() === email.toLowerCase(),
    );

    if (!user) {
      const foundEmails = users
        .map((u: JiraUser) => u.emailAddress || 'no email')
        .join(', ');
      throw new Error(
        `No exact match for email: ${email}. Found users: ${foundEmails}`,
      );
    }

    return user.accountId;
  } catch (error) {
    throw formatJiraError(
      error,
      `Failed to get user account ID for email ${email}`,
    );
  }
}

/**
 * Get Jira issue key from issue ID
 */
export async function getIssueKeyById(
  issueId: string | number,
): Promise<string> {
  try {
    // Validate issue ID using the schema
    const result = issueIdSchema().safeParse(issueId);
    if (!result.success) {
      throw new Error(
        result.error.errors[0].message || 'Issue ID validation failed',
      );
    }

    const baseUrl = await getJiraApiBaseUrl();
    const apiPath = `/rest/api/3/issue/${issueId}`;

    const response = await axios.get(`${baseUrl}${apiPath}`, {
      headers: {
        Authorization: authHeader,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
    });
    return response.data.key;
  } catch (error) {
    throw formatJiraError(error, `Failed to get issue key for ID ${issueId}`);
  }
}

/**
 * Get Jira issue from issue ID or key
 */
export async function getIssue(idOrKey: string | number): Promise<{
  id: string;
  key: string;
  /** If the issue has a Tempo account associated, this will be the account ID */
  tempoAccountId?: string;
}> {
  try {
    // Validate issue ID using the schema
    const result = idOrKeySchema().safeParse(idOrKey);
    if (!result.success) {
      throw new Error(
        result.error.errors[0].message || 'Issue identifier validation failed',
      );
    }

    const baseUrl = await getJiraApiBaseUrl();
    const apiPath = `/rest/api/3/issue/${idOrKey}`;

    const response = await axios.get(`${baseUrl}${apiPath}`, {
      headers: {
        Authorization: authHeader,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
    });

    // Find the Tempo account key
    const tempoAccountId = config.jiraApi.tempoAccountCustomFieldId
      ? response.data.fields[
          `customfield_${config.jiraApi.tempoAccountCustomFieldId}`
        ]?.id
      : undefined;

    const id = response.data.id;
    const key = response.data.key;

    return {
      id,
      key,
      ...(tempoAccountId ? { tempoAccountId } : {}),
    };
  } catch (error) {
    throw formatJiraError(error, `Failed to get issue for ${idOrKey}`);
  }
}
