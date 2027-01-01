package tigerblood

import "strconv"

// AccountStatus says what became of a new account: [AccountCreated], [AccountExists], or the reason why not.
// docs/reference.md explains them all. The numbers are the same as TigerBeetle's.
type AccountStatus uint32

// TransferStatus says what became of a new transfer: [TransferCreated], [TransferExists], or the reason why not.
// docs/reference.md explains them all. The numbers are the same as TigerBeetle's.
type TransferStatus uint32

// What can become of a new account.
const (
	AccountCreated                              AccountStatus = 4294967295
	AccountLinkedEventFailed                    AccountStatus = 1
	AccountLinkedEventChainOpen                 AccountStatus = 2
	AccountTimestampMustBeZero                  AccountStatus = 3
	AccountIDMustNotBeZero                      AccountStatus = 6
	AccountIDMustNotBeIntMax                    AccountStatus = 7
	AccountFlagsAreMutuallyExclusive            AccountStatus = 8
	AccountDebitsPendingMustBeZero              AccountStatus = 9
	AccountDebitsPostedMustBeZero               AccountStatus = 10
	AccountCreditsPendingMustBeZero             AccountStatus = 11
	AccountCreditsPostedMustBeZero              AccountStatus = 12
	AccountLedgerMustNotBeZero                  AccountStatus = 13
	AccountCodeMustNotBeZero                    AccountStatus = 14
	AccountExistsWithDifferentFlags             AccountStatus = 15
	AccountExistsWithDifferentUserData128       AccountStatus = 16
	AccountExistsWithDifferentUserData64        AccountStatus = 17
	AccountExistsWithDifferentUserData32        AccountStatus = 18
	AccountExistsWithDifferentLedger            AccountStatus = 19
	AccountExistsWithDifferentCode              AccountStatus = 20
	AccountExists                               AccountStatus = 21
	AccountImportedEventExpected                AccountStatus = 22
	AccountImportedEventNotExpected             AccountStatus = 23
	AccountImportedEventTimestampOutOfRange     AccountStatus = 24
	AccountImportedEventTimestampMustNotAdvance AccountStatus = 25
	AccountImportedEventTimestampMustNotRegress AccountStatus = 26
)

// What can become of a new transfer.
const (
	TransferCreated                                         TransferStatus = 4294967295
	TransferLinkedEventFailed                               TransferStatus = 1
	TransferLinkedEventChainOpen                            TransferStatus = 2
	TransferTimestampMustBeZero                             TransferStatus = 3
	TransferIDMustNotBeZero                                 TransferStatus = 5
	TransferIDMustNotBeIntMax                               TransferStatus = 6
	TransferFlagsAreMutuallyExclusive                       TransferStatus = 7
	TransferDebitAccountIDMustNotBeZero                     TransferStatus = 8
	TransferDebitAccountIDMustNotBeIntMax                   TransferStatus = 9
	TransferCreditAccountIDMustNotBeZero                    TransferStatus = 10
	TransferCreditAccountIDMustNotBeIntMax                  TransferStatus = 11
	TransferAccountsMustBeDifferent                         TransferStatus = 12
	TransferPendingIDMustBeZero                             TransferStatus = 13
	TransferPendingIDMustNotBeZero                          TransferStatus = 14
	TransferPendingIDMustNotBeIntMax                        TransferStatus = 15
	TransferPendingIDMustBeDifferent                        TransferStatus = 16
	TransferTimeoutReservedForPendingTransfer               TransferStatus = 17
	TransferLedgerMustNotBeZero                             TransferStatus = 19
	TransferCodeMustNotBeZero                               TransferStatus = 20
	TransferDebitAccountNotFound                            TransferStatus = 21
	TransferCreditAccountNotFound                           TransferStatus = 22
	TransferAccountsMustHaveTheSameLedger                   TransferStatus = 23
	TransferTransferMustHaveTheSameLedgerAsAccounts         TransferStatus = 24
	TransferPendingTransferNotFound                         TransferStatus = 25
	TransferPendingTransferNotPending                       TransferStatus = 26
	TransferPendingTransferHasDifferentDebitAccountID       TransferStatus = 27
	TransferPendingTransferHasDifferentCreditAccountID      TransferStatus = 28
	TransferPendingTransferHasDifferentLedger               TransferStatus = 29
	TransferPendingTransferHasDifferentCode                 TransferStatus = 30
	TransferExceedsPendingTransferAmount                    TransferStatus = 31
	TransferPendingTransferHasDifferentAmount               TransferStatus = 32
	TransferPendingTransferAlreadyPosted                    TransferStatus = 33
	TransferPendingTransferAlreadyVoided                    TransferStatus = 34
	TransferPendingTransferExpired                          TransferStatus = 35
	TransferExistsWithDifferentFlags                        TransferStatus = 36
	TransferExistsWithDifferentDebitAccountID               TransferStatus = 37
	TransferExistsWithDifferentCreditAccountID              TransferStatus = 38
	TransferExistsWithDifferentAmount                       TransferStatus = 39
	TransferExistsWithDifferentPendingID                    TransferStatus = 40
	TransferExistsWithDifferentUserData128                  TransferStatus = 41
	TransferExistsWithDifferentUserData64                   TransferStatus = 42
	TransferExistsWithDifferentUserData32                   TransferStatus = 43
	TransferExistsWithDifferentTimeout                      TransferStatus = 44
	TransferExistsWithDifferentCode                         TransferStatus = 45
	TransferExists                                          TransferStatus = 46
	TransferOverflowsDebitsPending                          TransferStatus = 47
	TransferOverflowsCreditsPending                         TransferStatus = 48
	TransferOverflowsDebitsPosted                           TransferStatus = 49
	TransferOverflowsCreditsPosted                          TransferStatus = 50
	TransferOverflowsDebits                                 TransferStatus = 51
	TransferOverflowsCredits                                TransferStatus = 52
	TransferOverflowsTimeout                                TransferStatus = 53
	TransferExceedsCredits                                  TransferStatus = 54
	TransferExceedsDebits                                   TransferStatus = 55
	TransferImportedEventExpected                           TransferStatus = 56
	TransferImportedEventNotExpected                        TransferStatus = 57
	TransferImportedEventTimestampOutOfRange                TransferStatus = 58
	TransferImportedEventTimestampMustNotAdvance            TransferStatus = 59
	TransferImportedEventTimestampMustNotRegress            TransferStatus = 60
	TransferImportedEventTimestampMustPostdateDebitAccount  TransferStatus = 61
	TransferImportedEventTimestampMustPostdateCreditAccount TransferStatus = 62
	TransferImportedEventTimeoutMustBeZero                  TransferStatus = 63
	TransferClosingTransferMustBePending                    TransferStatus = 64
	TransferDebitAccountAlreadyClosed                       TransferStatus = 65
	TransferCreditAccountAlreadyClosed                      TransferStatus = 66
	TransferExistsWithDifferentLedger                       TransferStatus = 67
	TransferIDAlreadyFailed                                 TransferStatus = 68
)

var accountStatusNames = map[AccountStatus]string{
	AccountCreated:                              "Created",
	AccountLinkedEventFailed:                    "LinkedEventFailed",
	AccountLinkedEventChainOpen:                 "LinkedEventChainOpen",
	AccountTimestampMustBeZero:                  "TimestampMustBeZero",
	AccountIDMustNotBeZero:                      "IdMustNotBeZero",
	AccountIDMustNotBeIntMax:                    "IdMustNotBeIntMax",
	AccountFlagsAreMutuallyExclusive:            "FlagsAreMutuallyExclusive",
	AccountDebitsPendingMustBeZero:              "DebitsPendingMustBeZero",
	AccountDebitsPostedMustBeZero:               "DebitsPostedMustBeZero",
	AccountCreditsPendingMustBeZero:             "CreditsPendingMustBeZero",
	AccountCreditsPostedMustBeZero:              "CreditsPostedMustBeZero",
	AccountLedgerMustNotBeZero:                  "LedgerMustNotBeZero",
	AccountCodeMustNotBeZero:                    "CodeMustNotBeZero",
	AccountExistsWithDifferentFlags:             "ExistsWithDifferentFlags",
	AccountExistsWithDifferentUserData128:       "ExistsWithDifferentUserData128",
	AccountExistsWithDifferentUserData64:        "ExistsWithDifferentUserData64",
	AccountExistsWithDifferentUserData32:        "ExistsWithDifferentUserData32",
	AccountExistsWithDifferentLedger:            "ExistsWithDifferentLedger",
	AccountExistsWithDifferentCode:              "ExistsWithDifferentCode",
	AccountExists:                               "Exists",
	AccountImportedEventExpected:                "ImportedEventExpected",
	AccountImportedEventNotExpected:             "ImportedEventNotExpected",
	AccountImportedEventTimestampOutOfRange:     "ImportedEventTimestampOutOfRange",
	AccountImportedEventTimestampMustNotAdvance: "ImportedEventTimestampMustNotAdvance",
	AccountImportedEventTimestampMustNotRegress: "ImportedEventTimestampMustNotRegress",
}

// String is the name of the status, such as "Exists".
func (s AccountStatus) String() string {
	if name, ok := accountStatusNames[s]; ok {
		return name
	}
	return "Unknown(" + strconv.FormatUint(uint64(s), 10) + ")"
}

var transferStatusNames = map[TransferStatus]string{
	TransferCreated:                                         "Created",
	TransferLinkedEventFailed:                               "LinkedEventFailed",
	TransferLinkedEventChainOpen:                            "LinkedEventChainOpen",
	TransferTimestampMustBeZero:                             "TimestampMustBeZero",
	TransferIDMustNotBeZero:                                 "IdMustNotBeZero",
	TransferIDMustNotBeIntMax:                               "IdMustNotBeIntMax",
	TransferFlagsAreMutuallyExclusive:                       "FlagsAreMutuallyExclusive",
	TransferDebitAccountIDMustNotBeZero:                     "DebitAccountIdMustNotBeZero",
	TransferDebitAccountIDMustNotBeIntMax:                   "DebitAccountIdMustNotBeIntMax",
	TransferCreditAccountIDMustNotBeZero:                    "CreditAccountIdMustNotBeZero",
	TransferCreditAccountIDMustNotBeIntMax:                  "CreditAccountIdMustNotBeIntMax",
	TransferAccountsMustBeDifferent:                         "AccountsMustBeDifferent",
	TransferPendingIDMustBeZero:                             "PendingIdMustBeZero",
	TransferPendingIDMustNotBeZero:                          "PendingIdMustNotBeZero",
	TransferPendingIDMustNotBeIntMax:                        "PendingIdMustNotBeIntMax",
	TransferPendingIDMustBeDifferent:                        "PendingIdMustBeDifferent",
	TransferTimeoutReservedForPendingTransfer:               "TimeoutReservedForPendingTransfer",
	TransferLedgerMustNotBeZero:                             "LedgerMustNotBeZero",
	TransferCodeMustNotBeZero:                               "CodeMustNotBeZero",
	TransferDebitAccountNotFound:                            "DebitAccountNotFound",
	TransferCreditAccountNotFound:                           "CreditAccountNotFound",
	TransferAccountsMustHaveTheSameLedger:                   "AccountsMustHaveTheSameLedger",
	TransferTransferMustHaveTheSameLedgerAsAccounts:         "TransferMustHaveTheSameLedgerAsAccounts",
	TransferPendingTransferNotFound:                         "PendingTransferNotFound",
	TransferPendingTransferNotPending:                       "PendingTransferNotPending",
	TransferPendingTransferHasDifferentDebitAccountID:       "PendingTransferHasDifferentDebitAccountId",
	TransferPendingTransferHasDifferentCreditAccountID:      "PendingTransferHasDifferentCreditAccountId",
	TransferPendingTransferHasDifferentLedger:               "PendingTransferHasDifferentLedger",
	TransferPendingTransferHasDifferentCode:                 "PendingTransferHasDifferentCode",
	TransferExceedsPendingTransferAmount:                    "ExceedsPendingTransferAmount",
	TransferPendingTransferHasDifferentAmount:               "PendingTransferHasDifferentAmount",
	TransferPendingTransferAlreadyPosted:                    "PendingTransferAlreadyPosted",
	TransferPendingTransferAlreadyVoided:                    "PendingTransferAlreadyVoided",
	TransferPendingTransferExpired:                          "PendingTransferExpired",
	TransferExistsWithDifferentFlags:                        "ExistsWithDifferentFlags",
	TransferExistsWithDifferentDebitAccountID:               "ExistsWithDifferentDebitAccountId",
	TransferExistsWithDifferentCreditAccountID:              "ExistsWithDifferentCreditAccountId",
	TransferExistsWithDifferentAmount:                       "ExistsWithDifferentAmount",
	TransferExistsWithDifferentPendingID:                    "ExistsWithDifferentPendingId",
	TransferExistsWithDifferentUserData128:                  "ExistsWithDifferentUserData128",
	TransferExistsWithDifferentUserData64:                   "ExistsWithDifferentUserData64",
	TransferExistsWithDifferentUserData32:                   "ExistsWithDifferentUserData32",
	TransferExistsWithDifferentTimeout:                      "ExistsWithDifferentTimeout",
	TransferExistsWithDifferentCode:                         "ExistsWithDifferentCode",
	TransferExists:                                          "Exists",
	TransferOverflowsDebitsPending:                          "OverflowsDebitsPending",
	TransferOverflowsCreditsPending:                         "OverflowsCreditsPending",
	TransferOverflowsDebitsPosted:                           "OverflowsDebitsPosted",
	TransferOverflowsCreditsPosted:                          "OverflowsCreditsPosted",
	TransferOverflowsDebits:                                 "OverflowsDebits",
	TransferOverflowsCredits:                                "OverflowsCredits",
	TransferOverflowsTimeout:                                "OverflowsTimeout",
	TransferExceedsCredits:                                  "ExceedsCredits",
	TransferExceedsDebits:                                   "ExceedsDebits",
	TransferImportedEventExpected:                           "ImportedEventExpected",
	TransferImportedEventNotExpected:                        "ImportedEventNotExpected",
	TransferImportedEventTimestampOutOfRange:                "ImportedEventTimestampOutOfRange",
	TransferImportedEventTimestampMustNotAdvance:            "ImportedEventTimestampMustNotAdvance",
	TransferImportedEventTimestampMustNotRegress:            "ImportedEventTimestampMustNotRegress",
	TransferImportedEventTimestampMustPostdateDebitAccount:  "ImportedEventTimestampMustPostdateDebitAccount",
	TransferImportedEventTimestampMustPostdateCreditAccount: "ImportedEventTimestampMustPostdateCreditAccount",
	TransferImportedEventTimeoutMustBeZero:                  "ImportedEventTimeoutMustBeZero",
	TransferClosingTransferMustBePending:                    "ClosingTransferMustBePending",
	TransferDebitAccountAlreadyClosed:                       "DebitAccountAlreadyClosed",
	TransferCreditAccountAlreadyClosed:                      "CreditAccountAlreadyClosed",
	TransferExistsWithDifferentLedger:                       "ExistsWithDifferentLedger",
	TransferIDAlreadyFailed:                                 "IdAlreadyFailed",
}

// String is the name of the status, such as "ExceedsCredits".
func (s TransferStatus) String() string {
	if name, ok := transferStatusNames[s]; ok {
		return name
	}
	return "Unknown(" + strconv.FormatUint(uint64(s), 10) + ")"
}
