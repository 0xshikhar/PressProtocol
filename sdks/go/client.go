package pressprotocol

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// Client represents the PressProtocol HTTP REST client.
type Client struct {
	endpoint   string
	apiKey     string
	httpClient *http.Client
}

// NewClient initializes a new PressProtocol client.
func NewClient(endpoint, apiKey string) *Client {
	return &Client{
		endpoint: strings.TrimRight(endpoint, "/"),
		apiKey:   apiKey,
		httpClient: &http.Client{
			Timeout: 15 * time.Second,
		},
	}
}

type PublishRawRequest struct {
	Title    string   `json:"title"`
	Content  string   `json:"content"`
	Format   string   `json:"format,omitempty"`
	Tags     []string `json:"tags,omitempty"`
	Author   string   `json:"author,omitempty"`
}

// PublishRequest is an alias to PublishRawRequest for convenient drop-in usage.
type PublishRequest = PublishRawRequest

type PublishSignedRequest struct {
	Title     string   `json:"title"`
	Content   string   `json:"content"`
	Tags      []string `json:"tags,omitempty"`
	Timestamp string   `json:"timestamp"`
	PublicKey string   `json:"publicKey"`
	Signature string   `json:"signature"`
}

type PublishResponse struct {
	Success   bool              `json:"success"`
	CID       string            `json:"cid"`
	Title     string            `json:"title"`
	Tags      []string          `json:"tags"`
	Timestamp string            `json:"timestamp"`
	URLs      map[string]string `json:"urls,omitempty"`
}

type PublisherInfo struct {
	PublicKey  string `json:"publicKey,omitempty"`
	Pubkey     string `json:"pubkey,omitempty"`
	Signature  string `json:"signature,omitempty"`
	SigVersion int    `json:"sigVersion,omitempty"`
}

func (p *PublisherInfo) EffectivePublicKey() string {
	if p == nil {
		return ""
	}
	if p.PublicKey != "" {
		return p.PublicKey
	}
	return p.Pubkey
}

type ResolveData struct {
	CID       string         `json:"cid,omitempty"`
	Title     string         `json:"title,omitempty"`
	Content   string         `json:"content,omitempty"`
	Tags      []string       `json:"tags,omitempty"`
	Timestamp string         `json:"timestamp,omitempty"`
	CreatedAt string         `json:"createdAt,omitempty"`
	Signature string         `json:"signature,omitempty"`
	Publisher *PublisherInfo `json:"publisher,omitempty"`
}

type ResolveResponse struct {
	CID             string         `json:"cid"`
	Title           string         `json:"title,omitempty"`
	Content         string         `json:"content,omitempty"`
	Tags            []string       `json:"tags,omitempty"`
	Timestamp       string         `json:"timestamp,omitempty"`
	Signature       string         `json:"signature,omitempty"`
	Verified        *bool          `json:"verified,omitempty"`
	SignatureStatus string         `json:"signatureStatus,omitempty"`
	Publisher       *PublisherInfo `json:"publisher,omitempty"`
	Data            *ResolveData   `json:"data,omitempty"`
	RawURL          string         `json:"rawUrl,omitempty"`
	IPFSGatewayURL  string         `json:"ipfsGatewayUrl,omitempty"`
	TorGatewayURL   string         `json:"torGatewayUrl,omitempty"`
}

type VerifyRequest struct {
	CID       string   `json:"cid,omitempty"`
	Content   string   `json:"content"`
	PublicKey string   `json:"publicKey"`
	Signature string   `json:"signature"`
	Title     string   `json:"title,omitempty"`
	Tags      []string `json:"tags,omitempty"`
	Timestamp string   `json:"timestamp,omitempty"`
}

type VerifyResponse struct {
	IsValid        bool    `json:"isValid"`
	CIDMatches     bool    `json:"cidMatches"`
	SignatureValid bool    `json:"signatureValid"`
	Algorithm      string  `json:"algorithm"`
	ComputedCID    string  `json:"computedCID"`
	LatencyMs      float64 `json:"latencyMs"`
}

// PublishRaw publishes raw content via node signing.
func (c *Client) PublishRaw(req *PublishRawRequest) (*PublishResponse, error) {
	body, err := json.Marshal(req)
	if err != nil {
		return nil, err
	}

	httpReq, err := http.NewRequest("POST", c.endpoint+"/api/v1/publish/raw", bytes.NewBuffer(body))
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "application/json")
	if c.apiKey != "" {
		httpReq.Header.Set("Authorization", "Bearer "+c.apiKey)
		httpReq.Header.Set("X-API-Key", c.apiKey)
	}

	resp, err := c.httpClient.Do(httpReq)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	respBytes, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}

	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("API error (%d): %s", resp.StatusCode, string(respBytes))
	}

	var result PublishResponse
	if err := json.Unmarshal(respBytes, &result); err != nil {
		return nil, err
	}

	return &result, nil
}

// Verify verifies an article against its signature.
func (c *Client) Verify(req *VerifyRequest) (*VerifyResponse, error) {
	body, err := json.Marshal(req)
	if err != nil {
		return nil, err
	}

	httpReq, err := http.NewRequest("POST", c.endpoint+"/api/v1/verify", bytes.NewBuffer(body))
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("Content-Type", "application/json")

	resp, err := c.httpClient.Do(httpReq)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	respBytes, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}

	var result VerifyResponse
	if err := json.Unmarshal(respBytes, &result); err != nil {
		return nil, err
	}

	return &result, nil
}

// PublishSigned relays a client-signed article in zero-custody mode.
func (c *Client) PublishSigned(req *PublishSignedRequest) (*PublishResponse, error) {
	body, err := json.Marshal(req)
	if err != nil {
		return nil, err
	}

	httpReq, err := http.NewRequest("POST", c.endpoint+"/api/v1/publish/signed", bytes.NewBuffer(body))
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "application/json")
	if c.apiKey != "" {
		httpReq.Header.Set("Authorization", "Bearer "+c.apiKey)
		httpReq.Header.Set("X-API-Key", c.apiKey)
	}

	resp, err := c.httpClient.Do(httpReq)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	respBytes, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}

	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("API error (%d): %s", resp.StatusCode, string(respBytes))
	}

	var result PublishResponse
	if err := json.Unmarshal(respBytes, &result); err != nil {
		return nil, err
	}

	return &result, nil
}

// Resolve resolves content and multi-transport availability for a given CID.
func (c *Client) Resolve(cid string) (*ResolveResponse, error) {
	httpReq, err := http.NewRequest("GET", c.endpoint+"/api/v1/resolve/"+cid, nil)
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("Accept", "application/json")

	resp, err := c.httpClient.Do(httpReq)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	respBytes, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}

	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("API error (%d): %s", resp.StatusCode, string(respBytes))
	}

	var result ResolveResponse
	if err := json.Unmarshal(respBytes, &result); err != nil {
		return nil, err
	}

	// Normalize nested `data` responses returned by core/node into top-level fields.
	if result.Data != nil {
		if result.CID == "" {
			result.CID = result.Data.CID
		}
		if result.Title == "" {
			result.Title = result.Data.Title
		}
		if result.Content == "" {
			result.Content = result.Data.Content
		}
		if len(result.Tags) == 0 && len(result.Data.Tags) > 0 {
			result.Tags = result.Data.Tags
		}
		if result.Timestamp == "" {
			if result.Data.Timestamp != "" {
				result.Timestamp = result.Data.Timestamp
			} else if result.Data.CreatedAt != "" {
				result.Timestamp = result.Data.CreatedAt
			}
		}
		if result.Publisher == nil && result.Data.Publisher != nil {
			result.Publisher = result.Data.Publisher
		}
		if result.Signature == "" && result.Data.Signature != "" {
			result.Signature = result.Data.Signature
		}
	}
	if result.Publisher != nil && result.Publisher.Signature == "" && result.Signature != "" {
		result.Publisher.Signature = result.Signature
	}

	return &result, nil
}

// Health checks the status of the node or edge worker gateway.
// It tries /health first (supported by both core/node and core/worker) and falls back
// to /api/node/health or /api/v1/health when an endpoint returns 404.
func (c *Client) Health() (map[string]interface{}, error) {
	paths := []string{"/health", "/api/node/health", "/api/v1/health"}
	var lastErr error

	for i, healthPath := range paths {
		httpReq, err := http.NewRequest("GET", c.endpoint+healthPath, nil)
		if err != nil {
			return nil, err
		}
		httpReq.Header.Set("Accept", "application/json")

		resp, err := c.httpClient.Do(httpReq)
		if err != nil {
			return nil, err
		}

		respBytes, readErr := io.ReadAll(resp.Body)
		resp.Body.Close()
		if readErr != nil {
			return nil, readErr
		}

		if resp.StatusCode == http.StatusNotFound && i < len(paths)-1 {
			lastErr = fmt.Errorf("API error (%d): %s", resp.StatusCode, string(respBytes))
			continue
		}
		if resp.StatusCode >= 400 {
			return nil, fmt.Errorf("API error (%d): %s", resp.StatusCode, string(respBytes))
		}

		var result map[string]interface{}
		if err := json.Unmarshal(respBytes, &result); err != nil {
			return nil, err
		}
		return result, nil
	}

	if lastErr != nil {
		return nil, lastErr
	}
	return nil, fmt.Errorf("health check failed")
}
